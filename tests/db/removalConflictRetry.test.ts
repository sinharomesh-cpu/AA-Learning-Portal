import { randomBytes, randomUUID } from 'node:crypto';
import type { ReservedSql } from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideProfileChange } from '@/server/admin';
import { setBookChapters, setBookStatus } from '@/server/books';
import { saveTeacherProfile } from '@/server/teacherProfile';
import { removeTeacher, updateTeacherLinks } from '@/server/teacherLinks';
import { activeLink, createAdult, createChild, userActor } from './helpers';
import { RESPLIT, singlePdfBook } from './bookFixtures';
import { actor, freshDatabase, settle, untilWaiting, type Pg } from './concurrency';

/**
 * Removal-side retry (RD-1 remediation Rev 2, BA review of 11 Nov 2026, §3). Executable tests for
 * every wrapped path: T1 updateTeacherLinks, T2 removeTeacher, A3 decideProfileChange,
 * B1 setBookStatus, B3 setBookChapters. For each path:
 *  1. GENUINE two-session deadlock, the path is the victim: PostgreSQL aborts it (40P01), the WHOLE
 *     operation is re-run once and commits; its effects equal those of an uncontended run (audit,
 *     outbox and notification rows exactly once).
 *  2. Same deadlock, the competing session is the victim: the path commits on its first attempt.
 *  3. Three consecutive retryable failures (40001): 'busy', and nothing of any attempt remains.
 *  4. Two retryable failures then success: committed once, effects exactly once.
 *  5. Non-retryable SQLSTATEs (23514, 42501, 23505): thrown unchanged after ONE attempt; nothing saved.
 *  6. Re-evaluation: after the path lost a deadlock, the competing session changes the facts the
 *     path's checks depend on and commits; the retry runs every check again and refuses, writing nothing.
 *
 * Deadlock recipe (session X is a raw connection, the path runs on its own pool):
 *   X: BEGIN; LOCK TABLE audit_events IN SHARE MODE        -> the path will wait at its first audit insert
 *   path: runs until it holds row R1 and waits at that audit insert   [observed in pg_locks]
 *   X: requests R1 (SELECT ... FOR UPDATE)                  [observed waiting, blocked by the path]
 *   -> a genuine cycle. The session whose deadlock_timeout expires first while the cycle exists
 *      detects it and is aborted: path 1s / X 5s makes the path the victim; path 5s / X 0.2s, X.
 *
 * Retryable and non-retryable failures are injected by a TEST-ONLY trigger in this file's own
 * throw-away database (never in the shared test database): BEFORE INSERT on audit_events, for one
 * event type, raises a chosen SQLSTATE for the first n inserts, counted by a sequence (sequences are
 * not rolled back, so attempts in aborted transactions are counted).
 *
 * Attempts are counted exactly: withConflictRetry is wrapped (pass-through) to record each retry.
 * Synthetic accounts and generated files only.
 */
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
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';
beforeAll(async () => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
  db = await freshDatabase('rmretry');
  sql = db.sql;
  url = db.url;
  await sql.unsafe(`
    CREATE TABLE test_fault (event_type text PRIMARY KEY, sqlstate text NOT NULL, fail_times int NOT NULL);
    CREATE SEQUENCE test_fault_seq;
    CREATE FUNCTION test_fault_inject() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE f test_fault;
    BEGIN
      SELECT * INTO f FROM test_fault WHERE event_type = NEW.event_type;
      IF FOUND AND nextval('test_fault_seq') <= f.fail_times THEN
        RAISE EXCEPTION 'test fault % on %', f.sqlstate, NEW.event_type USING ERRCODE = f.sqlstate;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fault_inject BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fault_inject();`);
});
afterAll(async () => db?.drop());
beforeEach(async () => {
  retries.length = 0;
  await sql`DELETE FROM test_fault`;
  await sql`SELECT setval('test_fault_seq', 1, false)`;
});

async function inject(eventType: string, sqlstate: string, failTimes: number) {
  await sql`INSERT INTO test_fault (event_type, sqlstate, fail_times) VALUES (${eventType}, ${sqlstate}, ${failTimes})`;
}
/** How many audit inserts of the injected type were attempted (one per attempt that reached it). */
const faultAttempts = async () =>
  Number(
    (
      await sql<Array<{ n: string }>>`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM test_fault_seq`
    )[0]!.n,
  );

// ------------------------------------------------------------------ fixtures (synthetic)

async function teacher(subjects: string[]) {
  const [t] = await sql<{ id: string; email: string }[]>`
    INSERT INTO accounts (role, status, email, display_name, password_hash)
    VALUES ('teacher', 'active', ${`teacher-${randomUUID().slice(0, 8)}@example.com`}, 'Teacher A. Rao', 'x')
    RETURNING id, email`;
  const owner = await createAdult(sql, 'superadmin');
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t!.id}, 'self_registered', 'approved', ${subjects}, ${[4, 5]}, ${owner}, now())`;
  return t!;
}

/** A confirmed lesson three days ahead (inserted as the existing lesson tests do: triggers skipped for this row). */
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

interface Fx {
  parent: string;
  children: string[];
  teacher?: string;
  links: string[];
  lesson?: string;
  book?: string;
  owner?: string;
  ids: string[]; // every account in the fixture (for effect queries)
}

async function teacherFamily(): Promise<Fx> {
  const parent = await createAdult(sql, 'parent');
  const kiran = await createChild(sql, parent);
  const meera = await createChild(sql, parent);
  await sql`UPDATE student_profiles SET subjects = ${['maths', 'science']} WHERE account_id IN (${kiran}, ${meera})`;
  const t = await teacher(['science', 'maths']);
  const links = [
    await activeLink(sql, { teacher: t.id, child: kiran, parent, subjects: ['science', 'maths'] }),
    await activeLink(sql, { teacher: t.id, child: meera, parent, subjects: ['science'] }),
  ];
  const l = await lesson(t.id, meera, parent, 'science');
  return { parent, children: [kiran, meera], teacher: t.id, links, lesson: l, ids: [parent, kiran, meera, t.id] };
}

async function profileChangeFamily(): Promise<Fx> {
  const f = await teacherFamily();
  const r = await saveTeacherProfile(
    sql,
    f.teacher!,
    {
      name: 'Teacher A. Rao',
      timeZone: 'Asia/Kolkata',
      subjects: ['science'], // drops maths: kiran's link loses maths, the parent is told
      grades: [4, 5],
      bio: 'Primary teacher for many years.',
      curricula: [],
      experienceYears: null,
      acceptTerms: false,
    },
    'submit',
  );
  if (!r.ok) throw new Error(JSON.stringify(r));
  const owner = await createAdult(sql, 'superadmin');
  return { ...f, owner };
}

async function bookFamily(): Promise<Fx> {
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id IN (${a}, ${b})`;
  const book = await singlePdfBook(sql, parent, [a, b]);
  retries.length = 0;
  return { parent, children: [a, b], links: [], book, ids: [parent, a, b] };
}

// ------------------------------------------------------------------ observations

/** Every effect of the fixture's accounts, as counted strings (ids replaced by roles), for exactly-once checks. */
async function effects(f: Fx): Promise<Record<string, number>> {
  const role = (id: string | null) => {
    const i = id ? f.ids.indexOf(id) : -1;
    return i < 0 ? 'other' : (['parent', 'child1', 'child2', 'teacher'][i] ?? 'other');
  };
  const out: Record<string, number> = {};
  const add = (k: string) => (out[k] = (out[k] ?? 0) + 1);
  const audit = await sql<Array<{ event_type: string; actor_id: string | null }>>`
    SELECT event_type, actor_id FROM audit_events
    WHERE actor_id = ANY(${f.ids}::uuid[]) OR subject_id = ANY(${f.ids}::uuid[])
       OR details->>'lesson' = ${f.lesson ?? ''} OR details->>'bookId' = ${f.book ?? ''}`;
  for (const a of audit) add(`audit:${a.event_type}`);
  const notes = await sql<Array<{ recipient_id: string; type: string }>>`
    SELECT recipient_id, type FROM notifications WHERE recipient_id = ANY(${f.ids}::uuid[])`;
  for (const n of notes) add(`notification:${role(n.recipient_id)}:${n.type}`);
  const mails = await sql<Array<{ to_address: string; template: string; id: string | null }>>`
    SELECT o.to_address, o.template, a.id FROM email_outbox o LEFT JOIN accounts a ON a.email = o.to_address
    WHERE a.id = ANY(${f.ids}::uuid[])`;
  for (const m of mails) add(`email:${role(m.id)}:${m.template}`);
  return out;
}

/** What an operation added: after minus before (fixtures may already hold rows of the same kind). */
function delta(after: Record<string, number>, before: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) if (v - (before[k] ?? 0) !== 0) out[k] = v - (before[k] ?? 0);
  return out;
}

/** The business state the path changes (for "no partial change"). */
async function state(f: Fx): Promise<unknown> {
  return {
    links:
      await sql`SELECT id, status, subjects FROM teacher_student_links WHERE id = ANY(${f.links}::uuid[]) ORDER BY id`,
    lesson: f.lesson ? await sql`SELECT status FROM lessons WHERE id = ${f.lesson}` : null,
    profile: f.teacher
      ? await sql`SELECT subjects, pending_subjects, change_submitted_at IS NOT NULL AS waiting FROM teacher_profiles WHERE account_id = ${f.teacher}`
      : null,
    bookChildren: f.book ? await sql`SELECT student_id FROM book_children WHERE book_id = ${f.book} ORDER BY 1` : null,
    chapters: f.book
      ? await sql`SELECT number, title, first_page, last_page FROM book_chapters WHERE book_id = ${f.book} AND archived_at IS NULL ORDER BY number`
      : null,
    archivedChapters: f.book
      ? (
          await sql`SELECT count(*)::int AS n FROM book_chapters WHERE book_id = ${f.book} AND archived_at IS NOT NULL`
        )[0]!.n
      : null,
  };
}

// ------------------------------------------------------------------ the five paths

interface PathCase {
  key: string;
  label: string; // withConflictRetry label
  fixture: () => Promise<Fx>;
  run: (pool: Pg, f: Fx) => Promise<unknown>;
  ok: unknown;
  waitsAtAudit: string; // the first audit insert of the path (where X holds it)
  holdR1: (x: ReservedSql, f: Fx) => Promise<unknown>;
  lastAudit: string; // the last audit insert of the transaction (fault injection point)
  primaryAudit: string;
  /** Rows of primaryAudit one committed run writes (R-9 Option A: one per link; default 1). */
  primaryCount?: number;
  invalidate: (x: ReservedSql, f: Fx) => Promise<unknown>;
  refusal: unknown;
}

const CASES: PathCase[] = [
  {
    key: 'T1 updateTeacherLinks',
    label: 'teacher links change',
    fixture: teacherFamily,
    run: async (p, f) =>
      updateTeacherLinks(
        p,
        await userActor(p, f.parent),
        f.teacher!,
        [{ childId: f.children[0]!, subjects: ['science', 'maths'] }],
        new Date(),
        BASE,
      ),
    ok: { ok: true, removed: false, requested: 0 },
    waitsAtAudit: 'TEACHER_LINK_REMOVED',
    holdR1: (x, f) => x`SELECT 1 FROM teacher_student_links WHERE id = ${f.links[0]!} FOR UPDATE`,
    // R-9 Option A: no aggregated TEACHER_LINK_CHANGED row any more (Kiran's subjects are unchanged, so none is
    // written); the last audit insert is the lesson closed for Meera, whose link ends.
    lastAudit: 'LESSON_CLOSED_BY_AA_PRO',
    primaryAudit: 'TEACHER_LINK_REMOVED',
    invalidate: (x, f) =>
      x`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE parent_id = ${f.parent}`,
    refusal: { ok: false, reason: 'not_allowed' },
  },
  {
    key: 'T2 removeTeacher',
    label: 'teacher removal',
    fixture: teacherFamily,
    run: async (p, f) => removeTeacher(p, await userActor(p, f.parent), f.teacher!),
    ok: { ok: true },
    waitsAtAudit: 'TEACHER_LINK_REMOVED',
    holdR1: (x, f) => x`SELECT 1 FROM teacher_student_links WHERE id = ${f.links[0]!} FOR UPDATE`,
    lastAudit: 'LESSON_CLOSED_BY_AA_PRO',
    primaryAudit: 'TEACHER_LINK_REMOVED',
    primaryCount: 2, // R-9 Option A: one TEACHER_LINK_REMOVED per link (Kiran and Meera)
    invalidate: (x, f) =>
      x`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE parent_id = ${f.parent}`,
    refusal: { ok: false, reason: 'not_found' },
  },
  {
    key: 'A3 decideProfileChange',
    label: 'profile change decision',
    fixture: profileChangeFamily,
    run: (p, f) => decideProfileChange(p, f.owner!, f.teacher!, { decision: 'approve', note: 'Fine', baseUrl: BASE }),
    ok: { ok: true },
    waitsAtAudit: 'TEACHER_LINK_SUBJECTS_REDUCED (inside revalidateTeacherLinks)',
    holdR1: (x, f) => x`SELECT 1 FROM teacher_profiles WHERE account_id = ${f.teacher!} FOR UPDATE`,
    lastAudit: 'TEACHER_PROFILE_CHANGE_DECISION',
    primaryAudit: 'TEACHER_PROFILE_CHANGE_DECISION',
    invalidate: (
      x,
      f,
    ) => x`UPDATE teacher_profiles SET pending_subjects = NULL, pending_grades = NULL, change_submitted_at = NULL
                            WHERE account_id = ${f.teacher!}`,
    refusal: { ok: false, reason: 'not_found' },
  },
  {
    key: 'B1 setBookStatus',
    label: 'book change',
    fixture: bookFamily,
    run: (p, f) => setBookStatus(p, f.parent, f.book!, { childIds: [f.children[0]!] }),
    ok: { ok: true },
    waitsAtAudit: 'BOOK_CHANGED',
    holdR1: (x, f) =>
      x`SELECT 1 FROM book_children WHERE book_id = ${f.book!} AND student_id = ${f.children[1]!} FOR UPDATE`,
    lastAudit: 'BOOK_CHANGED',
    primaryAudit: 'BOOK_CHANGED',
    invalidate: (x, f) => x`UPDATE guardian_links SET status = 'revoked', revoked_at = now()
                            WHERE parent_id = ${f.parent} AND student_id = ${f.children[0]!}`,
    refusal: { ok: false, reason: 'children' },
  },
  {
    key: 'B3 setBookChapters',
    label: 'book split',
    fixture: bookFamily,
    run: (p, f) => setBookChapters(p, f.parent, f.book!, { chapters: RESPLIT, method: 'manual', pageOffset: null }),
    ok: { ok: true },
    waitsAtAudit: 'BOOK_SPLIT',
    holdR1: (x, f) =>
      x`SELECT 1 FROM book_chapters WHERE book_id = ${f.book!} AND number = 1 AND archived_at IS NULL FOR UPDATE`,
    lastAudit: 'BOOK_SPLIT',
    primaryAudit: 'BOOK_SPLIT',
    invalidate: (x, f) => x`UPDATE accounts SET status = 'suspended' WHERE id = ${f.parent}`,
    refusal: { ok: false, reason: 'not_allowed' },
  },
];

/**
 * Builds the deadlock. `pathTimeout`/`xTimeout` choose the victim. Returns the path's settled result
 * and X's settled statement; X's transaction is left open for the caller to finish.
 */
async function deadlock(c: PathCase, f: Fx, pathTimeout: string, xTimeout: string) {
  const pool = actor(url, 'rm-path', { max: 3, deadlockTimeout: pathTimeout });
  const X = actor(url, 'rm-competitor', { deadlockTimeout: xTimeout });
  const x = await X.reserve();
  await x`BEGIN`;
  await x`LOCK TABLE audit_events IN SHARE MODE`;
  const path = settle(c.run(pool, f) as Promise<unknown>);
  await untilWaiting(
    sql,
    `${c.key} holding its rows and waiting at its ${c.waitsAtAudit} audit insert`,
    'rm-path',
    {
      relation: 'audit_events',
    },
    { settled: path },
  );
  const xr = settle(c.holdR1(x, f));
  // Either X is observed waiting on the path's row lock, or the cycle was already resolved against X.
  await untilWaiting(
    sql,
    `competitor waiting on ${c.key}'s row lock (the cycle exists)`,
    'rm-competitor',
    { row: true },
    {
      blockedBy: 'rm-path',
      settled: xr,
      withinMs: 3000,
    },
  ).catch(async (e: Error) => {
    const r = await xr;
    if (!(r.ok === false && r.code === '40P01')) throw e; // resolved against X before we looked: allowed only as 40P01
  });
  let open = true;
  return {
    path,
    xr,
    x,
    finish: async (how: 'COMMIT' | 'ROLLBACK') => {
      if (!open) return;
      open = false;
      await x.unsafe(how);
      x.release();
      await X.end();
    },
    endPool: () => pool.end(),
  };
}

describe.each(CASES)('$key: bounded whole-operation retry', (c) => {
  it('baseline (uncontended): commits once; these effects are the exactly-once reference', async () => {
    const f = await c.fixture();
    const before = await effects(f);
    expect(await c.run(sql, f)).toEqual(c.ok);
    expect(retries).toEqual([]);
    expect(delta(await effects(f), before)[`audit:${c.primaryAudit}`]).toBe(c.primaryCount ?? 1);
  });

  it('GENUINE deadlock, the path is the victim: the whole operation is re-run once and commits; effects equal the uncontended run', async () => {
    const ref = await c.fixture();
    const refBefore = await effects(ref);
    await c.run(sql, ref);
    const expected = delta(await effects(ref), refBefore);
    retries.length = 0;
    const f = await c.fixture();
    const before = await effects(f);
    const d = await deadlock(c, f, '1s', '5s');
    try {
      expect(await d.xr).toEqual({ ok: true, value: expect.anything() }); // X survived: it got R1
      await d.finish('ROLLBACK'); // X changes nothing; the path's retry continues
      expect(await d.path).toEqual({ ok: true, value: c.ok });
      expect(retries).toEqual([{ label: c.label, code: '40P01', attempt: 1 }]); // exactly one retry, after 40P01
      expect(delta(await effects(f), before)).toEqual(expected); // audit, notifications, emails: same as uncontended
      expect(expected[`audit:${c.primaryAudit}`]).toBe(c.primaryCount ?? 1);
    } finally {
      await d.finish('ROLLBACK').catch(() => {});
      await d.endPool();
    }
  });

  it('GENUINE deadlock, the competing session is the victim: the path commits on its first attempt', async () => {
    const f = await c.fixture();
    const before = await effects(f);
    const d = await deadlock(c, f, '5s', '200ms');
    try {
      expect(await d.xr).toMatchObject({ ok: false, code: '40P01' }); // X was aborted
      await d.finish('ROLLBACK');
      expect(await d.path).toEqual({ ok: true, value: c.ok });
      expect(retries).toEqual([]);
      expect(delta(await effects(f), before)[`audit:${c.primaryAudit}`]).toBe(c.primaryCount ?? 1);
    } finally {
      await d.finish('ROLLBACK').catch(() => {});
      await d.endPool();
    }
  });

  it("three consecutive retryable failures (40001): 'busy', three attempts, and nothing of any attempt remains", async () => {
    const f = await c.fixture();
    const before = { state: await state(f), effects: await effects(f) };
    await inject(c.lastAudit, '40001', 3);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await c.run(sql, f)).toEqual({ ok: false, reason: 'busy' });
    } finally {
      errors.mockRestore();
    }
    expect(await faultAttempts()).toBe(3);
    expect(retries.map((r) => [r.code, r.attempt])).toEqual([
      ['40001', 1],
      ['40001', 2],
    ]);
    expect({ state: await state(f), effects: await effects(f) }).toEqual(before); // no partial change
  });

  it('two retryable failures, then success: committed once; effects exactly once', async () => {
    const ref = await c.fixture();
    const refBefore = await effects(ref);
    await c.run(sql, ref);
    const expected = delta(await effects(ref), refBefore);
    retries.length = 0;
    const f = await c.fixture();
    const before = await effects(f);
    await inject(c.lastAudit, '40001', 2);
    expect(await c.run(sql, f)).toEqual(c.ok);
    expect(await faultAttempts()).toBe(3);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2]);
    expect(delta(await effects(f), before)).toEqual(expected);
    expect(expected[`audit:${c.primaryAudit}`]).toBe(c.primaryCount ?? 1);
  });

  it.each(['23514', '42501', '23505'])(
    'non-retryable SQLSTATE %s is thrown unchanged after ONE attempt; nothing saved',
    async (code) => {
      const f = await c.fixture();
      const before = { state: await state(f), effects: await effects(f) };
      await inject(c.lastAudit, code, 1);
      const r = await settle(c.run(sql, f) as Promise<unknown>);
      expect(r).toMatchObject({ ok: false, code });
      expect(await faultAttempts()).toBe(1);
      expect(retries).toEqual([]);
      expect({ state: await state(f), effects: await effects(f) }).toEqual(before);
    },
  );

  it('checks are re-evaluated on the retry: the facts changed after the lost deadlock, so the retry refuses and writes nothing', async () => {
    const f = await c.fixture();
    const before = await effects(f);
    const d = await deadlock(c, f, '1s', '5s');
    try {
      expect(await d.xr).toEqual({ ok: true, value: expect.anything() }); // the path lost; X holds R1
      await c.invalidate(d.x, f); // e.g. the guardian link is revoked, the change withdrawn, the parent suspended
      await d.finish('COMMIT');
      expect(await d.path).toEqual({ ok: true, value: c.refusal }); // the retry re-ran the checks on current data
      expect(retries).toEqual([{ label: c.label, code: '40P01', attempt: 1 }]);
      expect(await effects(f)).toEqual(before); // nothing written by either attempt
    } finally {
      await d.finish('ROLLBACK').catch(() => {});
      await d.endPool();
    }
  });
});
