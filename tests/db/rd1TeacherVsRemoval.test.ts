import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';
import { decideProfileChange } from '@/server/admin';
import { saveDraft } from '@/server/conceptDiagrams';
import { saveTeacherProfile } from '@/server/teacherProfile';
import { removeTeacher, updateTeacherLinks } from '@/server/teacherLinks';
import { activeLink, createAdult, createChild } from './helpers';
import {
  INDEX_ORDER,
  PHYSICAL_ORDER,
  actor,
  completesWithoutWaiting,
  freshDatabase,
  settle,
  untilWaiting,
  type Pg,
} from './concurrency';

/**
 * R5 (BA review of Rev 2, item 2): the ACTUAL teacher RD-1 authoring write (saveDraft, application
 * function, proposal v6 triggers) against the ACTUAL removal operations T1 updateTeacherLinks,
 * T2 removeTeacher and A3 decideProfileChange. No test session takes part in any lock cycle here:
 * every lock in a cycle is taken by the application's own statements or by v6's own trigger.
 *
 * Test sessions are used ONLY for timing control (to stop one operation at a chosen statement, so a
 * given interleaving happens every time) and for lock-state probes. They never hold a lock that the
 * cycle depends on: each holder is released BEFORE the cycle can form.
 *
 * Lock orders involved (v6 concept_diagram_author_lock, teacher branch, p_student NULL for draft
 * writes): ONE statement `... FOR SHARE OF c, b, k, s, l, a, t`, which locks, for each in-scope
 * student in the plan's visiting order, the chapter, book, book_children row, student account,
 * LINK, teacher ACCOUNT and teacher PROFILE.
 *   - A3 locks the teacher account + profile FOR UPDATE first, then the links FOR UPDATE: the
 *     opposite order to the teacher's link -> account -> profile. A cycle is possible.
 *   - T1/T2 lock only link rows (one statement, link-index order = student id order) and write no
 *     row the teacher locks before its links. A cycle needs TWO in-scope students visited in a
 *     different order by the two statements; whether that happens depends on the query plan.
 * Every interleaving below asserts its lock states (pg_locks waits, pg_blocking_pids, NOWAIT probes).
 * Rev 4 test (restored from the Rev 4 bundle, 13 Nov 2026), adapted to the NEW LOCAL IMPLEMENTATION's
 * result shapes ('not_owner' -> 'not_found') and the v7 candidate.
 * Needs AA_RD1_DUAL_AUTHOR_SQL=<v7 candidate sql>,<D1 config>; skipped otherwise. Synthetic data only.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;

const retries = vi.hoisted(() => [] as Array<{ label: string; code: string; attempt: number }>);
vi.mock('@/server/db/conflictRetry', async (importOriginal) => {
  const m = await importOriginal<typeof import('@/server/db/conflictRetry')>();
  return {
    ...m,
    withConflictRetry: <T>(run: () => Promise<T>, o: Parameters<typeof m.withConflictRetry>[1] = {}) =>
      m.withConflictRetry(run, {
        ...o,
        onRetry: (i) => {
          retries.push({ label: o.label ?? '', ...i });
          o.onRetry?.(i);
        },
      }),
  };
});

const BASE = 'http://aa.test';
const T1 = 'teacher links change';
const T2 = 'teacher removal';
const A3 = 'profile change decision';
const SAVE = 'concept diagram save';
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';

const input = (title: string) => ({
  nodes: [
    {
      id: 'c',
      parentId: null,
      position: 0,
      title: 'Centre',
      explanation: 'x',
      example: null,
      source: null,
      linkLabel: null,
    },
    { id: 'a', parentId: 'c', position: 0, title, explanation: 'x', example: null, source: null, linkLabel: null },
  ],
  links: [],
  sourceNote: null,
});

interface Fx {
  parent: string;
  x: string; // first in heap order, verified by ctid (visited first by the teacher's lock statement: PHYSICAL_ORDER)
  y: string; // the smaller id (visited first by the path's link-index scan: INDEX_ORDER)
  teacher: string;
  owner: string;
  chapter: string;
  book: string;
  lesson: string;
  links: { x: string; y: string };
  ids: string[];
}

async function lesson(t: string, child: string, parent: string, subject: string) {
  return sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const [r] = await tx<{ id: string }[]>`
      INSERT INTO lessons (teacher_id, student_id, requested_by, subject, starts_at, minutes, ends_at, requested_at,
                           reply_deadline, status, confirmed_at, currency, rate_minor, price_minor, price_basis)
      SELECT ${t}, ${child}, ${parent}, ${subject}, s, 30, s + interval '30 minutes', s - interval '3 days',
             s - interval '3 days' + interval '48 hours', 'confirmed', s - interval '3 days' + interval '1 minute',
             'INR', 60000, 30000, 'listed'
      FROM (SELECT date_trunc('minute', now()) + interval '3 days' AS s) x
      RETURNING id`;
    return r!.id;
  });
}

/**
 * A parent, two children both given a published science book and both actively linked to one
 * approved teacher in science + maths, a lesson for y, and the teacher's draft ("Initial").
 * `drop`: the teacher submits a profile change dropping that subject (for A3).
 */
async function r5Family(drop?: 'maths' | 'science'): Promise<Fx> {
  // The cycle tests need child x BEFORE child y in heap order in every per-student table the
  // teacher's lock statement joins, and child y before child x in index order (see ordered()).
  // Insert order normally gives the heap order, but page pruning can reuse an earlier slot, so it
  // is verified (ctid) and the family is built again if it does not hold. Never left to chance.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const f = await buildR5Family(drop);
    if (await ordered(f)) return f;
  }
  throw new Error('fixture: could not build a family with the required heap and index order in 5 attempts');
}

/** x before y in heap order (accounts, book_children, links); y before x by student id (index order). */
async function ordered(f: Fx): Promise<boolean> {
  const [r] = await sql<{ ok: boolean }[]>`
    SELECT (SELECT ctid FROM accounts WHERE id = ${f.x}) < (SELECT ctid FROM accounts WHERE id = ${f.y})
       AND (SELECT ctid FROM book_children WHERE book_id = ${f.book} AND student_id = ${f.x})
         < (SELECT ctid FROM book_children WHERE book_id = ${f.book} AND student_id = ${f.y})
       AND (SELECT ctid FROM teacher_student_links WHERE id = ${f.links.x})
         < (SELECT ctid FROM teacher_student_links WHERE id = ${f.links.y})
       AND ${f.y}::uuid < ${f.x}::uuid AS ok`;
  return r!.ok === true;
}

async function buildR5Family(drop?: 'maths' | 'science'): Promise<Fx> {
  const parent = await createAdult(sql, 'parent');
  const x = await createChild(sql, parent);
  let y = await createChild(sql, parent);
  while (y > x) y = await createChild(sql, parent); // y must sort before x (extra children have no teacher link)
  await sql`UPDATE student_profiles SET subjects = ${['science', 'maths']} WHERE account_id IN (${x}, ${y})`;
  const owner = await createAdult(sql, 'superadmin');
  const [t] = await sql<{ id: string }[]>`
    INSERT INTO accounts (role, status, email, display_name, password_hash)
    VALUES ('teacher', 'active', ${`teacher-${randomUUID().slice(0, 8)}@example.com`}, 'Teacher A. Rao', 'x') RETURNING id`;
  const teacher = t!.id;
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${teacher}, 'self_registered', 'approved', ${['science', 'maths']}, ${[4, 5]}, ${owner}, now())`;
  const links = {
    x: await activeLink(sql, { teacher, child: x, parent, subjects: ['science', 'maths'] }),
    y: await activeLink(sql, { teacher, child: y, parent, subjects: ['science', 'maths'] }),
  };
  const [b] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${parent}, 'Sample science book', 'science', 'chapter_files') RETURNING id`;
  const [c] = await sql<{ id: string }[]>`
    INSERT INTO book_chapters (book_id, number, title) VALUES (${b!.id}, 1, 'Chapter 1 (sample)') RETURNING id`;
  await sql`INSERT INTO book_children (book_id, student_id) VALUES (${b!.id}, ${x}), (${b!.id}, ${y})`;
  await sql`UPDATE books SET status = 'published' WHERE id = ${b!.id}`;
  const l = await lesson(teacher, y, parent, 'science');
  await sql`SELECT concept_diagram_new_draft(${c!.id}, ${teacher})`;
  const s = await saveDraft(sql, teacher, c!.id, input('Initial'));
  if (!s.ok) throw new Error(JSON.stringify(s));
  if (drop) {
    const r = await saveTeacherProfile(
      sql,
      teacher,
      {
        name: 'Teacher A. Rao',
        timeZone: 'Asia/Kolkata',
        subjects: drop === 'maths' ? ['science'] : ['maths'],
        grades: [4, 5],
        bio: 'Primary teacher for many years.',
        curricula: [],
        experienceYears: null,
        acceptTerms: false,
      },
      'submit',
    );
    if (!r.ok) throw new Error(JSON.stringify(r));
  }
  retries.length = 0;
  return { parent, x, y, teacher, owner, chapter: c!.id, book: b!.id, lesson: l, links, ids: [parent, x, y, teacher] };
}

const run: Record<'T1' | 'T2' | 'A3', (p: Pg, f: Fx) => Promise<unknown>> = {
  T1: (p: Pg, f: Fx) =>
    updateTeacherLinks(p, f.parent, f.teacher, [{ childId: f.x, subjects: ['science', 'maths'] }], new Date(), BASE),
  T2: (p: Pg, f: Fx) => removeTeacher(p, f.parent, f.teacher),
  A3: (p: Pg, f: Fx) =>
    decideProfileChange(p, f.owner, f.teacher, { decision: 'approve', note: 'Fine', baseUrl: BASE }),
};
const OK = { T1: { ok: true, removed: false, requested: 0 }, T2: { ok: true }, A3: { ok: true } };
const LABEL = { T1, T2, A3 };

/** Effects of the fixture's accounts (audit, notifications, emails), as counts by kind and role. */
async function effects(f: Fx): Promise<Record<string, number>> {
  const role = (id: string | null) => ['parent', 'childX', 'childY', 'teacher'][id ? f.ids.indexOf(id) : -1] ?? 'other';
  const out: Record<string, number> = {};
  const add = (k: string) => (out[k] = (out[k] ?? 0) + 1);
  for (const a of await sql<Array<{ event_type: string }>>`
    SELECT event_type FROM audit_events
    WHERE actor_id = ANY(${f.ids}::uuid[]) OR subject_id = ANY(${f.ids}::uuid[]) OR details->>'lesson' = ${f.lesson}`)
    add(`audit:${a.event_type}`);
  for (const n of await sql<Array<{ recipient_id: string; type: string }>>`
    SELECT recipient_id, type FROM notifications WHERE recipient_id = ANY(${f.ids}::uuid[])`)
    add(`notification:${role(n.recipient_id)}:${n.type}`);
  for (const m of await sql<Array<{ template: string; id: string }>>`
    SELECT o.template, a.id FROM email_outbox o JOIN accounts a ON a.email = o.to_address WHERE a.id = ANY(${f.ids}::uuid[])`)
    add(`email:${role(m.id)}:${m.template}`);
  return out;
}
function delta(after: Record<string, number>, before: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) if (v - (before[k] ?? 0) !== 0) out[k] = v - (before[k] ?? 0);
  return out;
}
/** What the path adds when it runs alone (the exactly-once reference), on a twin fixture. */
async function reference(path: keyof typeof run, drop?: 'maths' | 'science') {
  const g = await r5Family(drop);
  const before = await effects(g);
  expect(await run[path](sql, g)).toEqual(OK[path]);
  retries.length = 0;
  return delta(await effects(g), before);
}
const draftTitle = async (f: Fx) =>
  (
    await sql<Array<{ title: string }>>`
    SELECT n.title FROM concept_nodes n JOIN chapter_concept_diagrams d ON d.id = n.diagram_id
    WHERE d.chapter_id = ${f.chapter} AND d.author_id = ${f.teacher} AND d.status = 'draft' AND n.node_key = 'a'`
  )[0]?.title;
const linkState = async (f: Fx) =>
  sql`SELECT student_id, status, subjects FROM teacher_student_links WHERE id IN (${f.links.x}, ${f.links.y}) ORDER BY student_id`;

/** Lock-state probe: is this row locked by someone (FOR UPDATE NOWAIT fails with 55P03)? Changes nothing. */
async function rowLocked(table: 'teacher_student_links' | 'accounts', id: string): Promise<boolean> {
  const done = new Error('probe');
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE NOWAIT`, [id]);
      throw done;
    });
  } catch (e) {
    if (e === done) return false;
    if ((e as { code?: string }).code === '55P03') return true;
    throw e;
  }
  return false;
}

/** A timing-control session: holds one lock until released (always released before any cycle forms). */
async function hold(statement: (h: Pg) => Promise<unknown>) {
  const H = actor(url, 'r5-hold');
  const h = await H.reserve();
  await h`BEGIN`;
  await statement(h as unknown as Pg);
  let open = true;
  return {
    release: async () => {
      if (!open) return;
      open = false;
      await h`COMMIT`;
      h.release();
      await H.end();
    },
  };
}

beforeAll(async () => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
  if (FILES.length >= 2) {
    db = await freshDatabase('r5', FILES);
    sql = db.sql;
    url = db.url;
  }
});
afterAll(async () => db?.drop());
beforeEach(() => {
  retries.length = 0;
});

describe.skipIf(FILES.length < 2)('R5: actual teacher RD-1 write vs A3 decideProfileChange', () => {
  it('[A3 first] A3 holds account, profile and links: the teacher write waits on a row A3 holds; no cycle; both commit, no retry', async () => {
    const f = await r5Family('maths');
    const P = actor(url, 'r5-path', { max: 3 });
    const T = actor(url, 'r5-teacher', { max: 3 });
    const Z = await hold((h) => h`LOCK TABLE audit_events IN SHARE MODE`);
    try {
      const path = settle(run.A3(P, f));
      await untilWaiting(
        sql,
        'A3 holding its rows, at its first audit insert',
        'r5-path',
        { relation: 'audit_events' },
        { settled: path },
      );
      const teacher = settle(saveDraft(T, f.teacher, f.chapter, input('Edit')));
      await untilWaiting(
        sql,
        'teacher write waiting on a row lock held by A3',
        'r5-teacher',
        { row: true },
        { blockedBy: 'r5-path', settled: teacher },
      );
      await Z.release();
      // A3 needs nothing the teacher holds (the teacher holds only chapter/book/child/student SHARE locks so far).
      expect(
        await completesWithoutWaiting(
          sql,
          'A3 after the audit hold is released',
          'r5-path',
          path.then((r) => (r.ok ? r.value : Promise.reject(r))),
        ),
      ).toEqual(OK.A3);
      expect(await teacher).toEqual({ ok: true, value: { ok: true, value: null } }); // maths dropped: still in scope
      expect(retries).toEqual([]);
      expect(await draftTitle(f)).toBe('Edit');
    } finally {
      await Z.release();
      await P.end();
      await T.end();
    }
  });

  it('[teacher first] teacher transaction open (raw v6 write): A3 waits on the teacher account row; no cycle', async () => {
    const f = await r5Family('maths');
    const P = actor(url, 'r5-path', { max: 3 });
    const Y = actor(url, 'r5-teacher-raw');
    const y = await Y.reserve();
    try {
      await y`BEGIN`;
      // The editor's write as the database executes it: the v6 trigger takes all teacher SHARE locks.
      await y`UPDATE concept_nodes SET title = 'Edit' WHERE node_key = 'a' AND diagram_id =
              (SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${f.chapter} AND author_id = ${f.teacher} AND status = 'draft')`;
      const path = settle(run.A3(P, f));
      await untilWaiting(
        sql,
        'A3 waiting on a row the teacher holds (account/profile)',
        'r5-path',
        { row: true },
        { blockedBy: 'r5-teacher-raw', settled: path },
      );
      await y`COMMIT`;
      expect(await path).toEqual({ ok: true, value: OK.A3 });
      expect(retries).toEqual([]);
    } finally {
      y.release();
      await Y.end();
      await P.end();
    }
  });

  /**
   * The cycle: A3 locks account + profile (then stops at its profile UPDATE, timing control Z);
   * the teacher locks chapter, book, child, student, LINK, then waits for the teacher ACCOUNT held by
   * A3 (asserted, and the link is probed as locked). Z is released: A3 asks for the links FOR UPDATE
   * and waits for the teacher -> a genuine A3 <-> teacher cycle. deadlock_timeout chooses the victim.
   */
  async function a3Cycle(f: Fx, a3Timeout: string, teacherTimeout: string) {
    const P = actor(url, 'r5-path', { max: 3, deadlockTimeout: a3Timeout });
    // PHYSICAL_ORDER: the teacher's lock statement reaches child x's row first (verified heap order),
    // so "the teacher already holds link x" below does not depend on the plan chosen.
    const T = actor(url, 'r5-teacher', { max: 3, deadlockTimeout: teacherTimeout, settings: PHYSICAL_ORDER });
    const Z = await hold((h) => h`LOCK TABLE teacher_profiles IN SHARE MODE`);
    try {
      const path = settle(run.A3(P, f));
      await untilWaiting(
        sql,
        'A3 holding account + profile, stopped at its profile UPDATE',
        'r5-path',
        { relation: 'teacher_profiles' },
        { settled: path },
      );
      const teacher = settle(saveDraft(T, f.teacher, f.chapter, input('Edit')));
      await untilWaiting(
        sql,
        'teacher write waiting on the teacher account row held by A3',
        'r5-teacher',
        { row: true },
        { blockedBy: 'r5-path', settled: teacher },
      );
      expect(await rowLocked('teacher_student_links', f.links.x)).toBe(true); // the teacher already holds a link (SHARE)
      await Z.release(); // from here on only A3 and the teacher hold locks
      return { path: await path, teacher: await teacher };
    } finally {
      await Z.release();
      await P.end();
      await T.end();
    }
  }

  it('[cycle] A3 is the victim: A3 is rolled back and re-run in full; effects exactly once; the teacher commits', async () => {
    const expected = await reference('A3', 'maths');
    const f = await r5Family('maths');
    const before = await effects(f);
    const r = await a3Cycle(f, '500ms', '60s');
    expect(r.path).toEqual({ ok: true, value: OK.A3 });
    expect(r.teacher).toEqual({ ok: true, value: { ok: true, value: null } });
    expect(retries).toEqual([{ label: A3, code: '40P01', attempt: 1 }]); // the genuine deadlock, A3 aborted once
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(await draftTitle(f)).toBe('Edit');
  });

  it('[cycle] the teacher is the victim: the teacher save is re-run in full and commits; A3 effects exactly once', async () => {
    const expected = await reference('A3', 'maths');
    const f = await r5Family('maths');
    const before = await effects(f);
    const r = await a3Cycle(f, '60s', '1s');
    expect(r.path).toEqual({ ok: true, value: OK.A3 });
    expect(r.teacher).toEqual({ ok: true, value: { ok: true, value: null } });
    expect(retries).toEqual([{ label: SAVE, code: '40P01', attempt: 1 }]);
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(await draftTitle(f)).toBe('Edit');
  });

  it('[cycle] the teacher is the victim and A3 removed its scope: the re-run re-checks scope, refuses, and changes nothing', async () => {
    const expected = await reference('A3', 'science');
    const f = await r5Family('science'); // A3 approves dropping science: the teacher loses the science book
    const before = await effects(f);
    const r = await a3Cycle(f, '60s', '1s');
    expect(r.path).toEqual({ ok: true, value: OK.A3 });
    expect(r.teacher).toEqual({ ok: true, value: { ok: false, error: 'not_found' } });
    expect(retries).toEqual([{ label: SAVE, code: '40P01', attempt: 1 }]);
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(await draftTitle(f)).toBe('Initial'); // no partial change from either teacher attempt
  });
});

describe.skipIf(FILES.length < 2).each(['T1', 'T2'] as const)('R5: actual teacher RD-1 write vs %s', (key) => {
  const teacherAfter = key === 'T1' ? { ok: true, value: null } : { ok: false, error: 'not_found' };

  it(`[${key} first] ${key} holds the link rows: the teacher write waits on a link; no cycle (${key} needs no row the teacher holds)`, async () => {
    const f = await r5Family();
    const P = actor(url, 'r5-path', { max: 3 });
    const T = actor(url, 'r5-teacher', { max: 3 });
    const Z = await hold((h) => h`LOCK TABLE audit_events IN SHARE MODE`);
    try {
      const path = settle(run[key](P, f));
      await untilWaiting(
        sql,
        `${key} holding the links, at its first audit insert`,
        'r5-path',
        { relation: 'audit_events' },
        { settled: path },
      );
      const teacher = settle(saveDraft(T, f.teacher, f.chapter, input('Edit')));
      await untilWaiting(
        sql,
        `teacher write waiting on a link row held by ${key}`,
        'r5-teacher',
        { row: true },
        { blockedBy: 'r5-path', settled: teacher },
      );
      await Z.release();
      expect(
        await completesWithoutWaiting(
          sql,
          `${key} after the audit hold is released`,
          'r5-path',
          path.then((r) => (r.ok ? r.value : Promise.reject(r))),
        ),
      ).toEqual(OK[key]);
      expect(await teacher).toEqual({ ok: true, value: teacherAfter }); // T1 keeps child x linked; T2 removes both
      expect(retries).toEqual([]);
    } finally {
      await Z.release();
      await P.end();
      await T.end();
    }
  });

  it(`[teacher first] teacher transaction open (raw v6 write): ${key} waits on a link the teacher holds; no cycle`, async () => {
    const f = await r5Family();
    const P = actor(url, 'r5-path', { max: 3 });
    const Y = actor(url, 'r5-teacher-raw');
    const y = await Y.reserve();
    try {
      await y`BEGIN`;
      await y`UPDATE concept_nodes SET title = 'Edit' WHERE node_key = 'a' AND diagram_id =
              (SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${f.chapter} AND author_id = ${f.teacher} AND status = 'draft')`;
      const path = settle(run[key](P, f));
      await untilWaiting(
        sql,
        `${key} waiting on a link row the teacher holds`,
        'r5-path',
        { row: true },
        { blockedBy: 'r5-teacher-raw', settled: path },
      );
      await y`COMMIT`;
      expect(await path).toEqual({ ok: true, value: OK[key] });
      expect(retries).toEqual([]);
      expect(await draftTitle(f)).toBe('Edit');
    } finally {
      y.release();
      await Y.end();
      await P.end();
    }
  });

  /**
   * Two in-scope students. The visiting order of each side is PINNED, not assumed (14 Nov 2026; the
   * earlier version relied on the plans PostgreSQL happened to choose and failed once in 15 runs when
   * the path's link scan ran in heap order):
   *  - the teacher's session plans with PHYSICAL_ORDER, so its lock statement visits the students in
   *    heap order, x first (the fixture verifies x precedes y by ctid in every joined table);
   *  - the path's session plans with INDEX_ORDER, so its `... FOR UPDATE` on the links uses the
   *    (teacher_id, student_id) index and visits y first (the fixture guarantees y < x).
   * Both are still asserted below by probing the row locks actually held. Timing control
   * Z holds child y's account row, so the teacher stops after locking x's link (probed) and before y's.
   * The path then locks y's link (probed) and waits for x's link (asserted). Z is released: the
   * teacher asks for y's link, held by the path -> a genuine teacher <-> path cycle.
   */
  async function linkCycle(f: Fx, pathTimeout: string, teacherTimeout: string) {
    const P = actor(url, 'r5-path', { max: 3, deadlockTimeout: pathTimeout, settings: INDEX_ORDER });
    const T = actor(url, 'r5-teacher', { max: 3, deadlockTimeout: teacherTimeout, settings: PHYSICAL_ORDER });
    const Z = await hold((h) => h`SELECT 1 FROM accounts WHERE id = ${f.y} FOR UPDATE`);
    // The pinned plans, recorded as a precondition: the path's link lock is an index scan in
    // (teacher_id, student_id) order, and the teacher's session uses no index scan at all.
    const linkPlan = (who: Pg) =>
      who
        .unsafe(
          `EXPLAIN (COSTS OFF) SELECT id FROM teacher_student_links
           WHERE teacher_id = '${f.teacher}' AND status <> 'removed' AND student_id = ANY('{${f.x},${f.y}}') FOR UPDATE`,
        )
        .then((rows) => rows.map((r) => String(r['QUERY PLAN'])).join(' | '));
    expect(await linkPlan(P)).toContain('Index Scan using teacher_student_links_live');
    expect(await linkPlan(T)).toMatch(/Seq Scan on teacher_student_links/);
    try {
      const teacher = settle(saveDraft(T, f.teacher, f.chapter, input('Edit')));
      await untilWaiting(
        sql,
        "teacher lock statement stopped at child y's account (timing hold)",
        'r5-teacher',
        { row: true },
        { blockedBy: 'r5-hold', settled: teacher },
      );
      expect({
        teacherHoldsLinkX: await rowLocked('teacher_student_links', f.links.x),
        linkYFree: !(await rowLocked('teacher_student_links', f.links.y)),
      }).toEqual({ teacherHoldsLinkX: true, linkYFree: true }); // plan precondition: x visited before y
      const path = settle(run[key](P, f));
      await untilWaiting(
        sql,
        `${key} waiting on child x's link, held by the teacher`,
        'r5-path',
        { row: true },
        { blockedBy: 'r5-teacher', settled: path },
      );
      expect(await rowLocked('teacher_student_links', f.links.y)).toBe(true); // plan precondition: the path locked y's link first
      await Z.release(); // from here on only the path and the teacher hold locks
      return { path: await path, teacher: await teacher };
    } finally {
      await Z.release();
      await P.end();
      await T.end();
    }
  }

  it(`[cycle] ${key} is the victim: rolled back and re-run in full; effects exactly once; the teacher commits`, async () => {
    const expected = await reference(key);
    const f = await r5Family();
    const before = await effects(f);
    const r = await linkCycle(f, '1s', '60s');
    expect(r.path).toEqual({ ok: true, value: OK[key] });
    expect(r.teacher).toEqual({ ok: true, value: { ok: true, value: null } }); // the teacher committed first, while still in scope
    expect(retries).toEqual([{ label: LABEL[key], code: '40P01', attempt: 1 }]);
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(await draftTitle(f)).toBe('Edit');
  });

  it(`[cycle] the teacher is the victim: the save is re-run, re-checks scope after ${key} committed (${key === 'T1' ? 'still in scope: commits' : 'no scope: refused, nothing changed'})`, async () => {
    const expected = await reference(key);
    const f = await r5Family();
    const before = await effects(f);
    const r = await linkCycle(f, '60s', '500ms');
    expect(r.path).toEqual({ ok: true, value: OK[key] });
    expect(r.teacher).toEqual({ ok: true, value: teacherAfter });
    expect(retries).toEqual([{ label: SAVE, code: '40P01', attempt: 1 }]);
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(await draftTitle(f)).toBe(key === 'T1' ? 'Edit' : 'Initial');
    expect((await linkState(f)).map((l) => l.status)).toEqual(
      key === 'T1' ? ['removed', 'active'] : ['removed', 'removed'],
    );
  });
});
