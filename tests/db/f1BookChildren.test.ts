import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';
import { setBookChapters, setBookStatus } from '@/server/books';
import { saveDraft } from '@/server/conceptDiagrams';
import { RESPLIT, singlePdfBook } from './bookFixtures';
import { activeLink, createAdult, createChild } from './helpers';
import {
  actor,
  assertNotWaiting,
  completesWithoutWaiting,
  freshDatabase,
  lockWaits,
  pending,
  settle,
  untilWaiting,
  type Pg,
} from './concurrency';

/**
 * F-1 (RD-1 remediation Rev 2; Rev 3: same-parent different-books test, and setBookStatus vs
 * setBookChapters on one book). Saving a book's child list:
 *  - changes only the rows that changed, so a teacher's concurrent concept-diagram write is never
 *    wrongly refused (teacher scenarios, kept from Rev 1, now with observed lock states);
 *  - is serialised per book by a transaction-scoped advisory lock, so two concurrent parent saves of
 *    different lists end as ONE complete requested list, never a union (new parent-vs-parent tests).
 *
 * GENUINE multi-session tests on a throw-away local database, synthetic data. Every wait is on an
 * observed lock state (concurrency.ts), never a fixed delay. Teacher authoring needs the dual-author
 * proposal: AA_RD1_DUAL_AUTHOR_SQL=<v8 candidate sql>,<D1 config>; the teacher scenarios are skipped without it
 * (the parent-vs-parent and sequential tests need no proposal SQL).
 *
 * How a parent's save is held open without changing the application: session Z takes
 * LOCK TABLE audit_events IN SHARE MODE, so setBookStatus does its book_children statements and then
 * waits at its audit insert, uncommitted. The test asserts that wait before the next step.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';
beforeAll(async () => {
  db = await freshDatabase('f1', FILES);
  sql = db.sql;
  url = db.url;
});
afterAll(async () => db?.drop());

const kids = async (book: string) =>
  (
    await sql<Array<{ s: string }>>`SELECT student_id::text AS s FROM book_children WHERE book_id = ${book} ORDER BY 1`
  ).map((r) => r.s);
const audits = async (parent: string) =>
  (
    await sql`SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'BOOK_CHANGED' AND actor_id = ${parent}`
  )[0]!.n as number;

/** A parent, three of their children, and a published book given to the first child only. */
async function family() {
  const parent = await createAdult(sql, 'parent');
  const [a, b, c] = [await createChild(sql, parent), await createChild(sql, parent), await createChild(sql, parent)];
  for (const k of [a, b, c]) await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const [bk] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${parent}, 'Sample science book', 'science', 'chapter_files') RETURNING id`;
  const [ch] = await sql<{ id: string }[]>`
    INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 1, 'Chapter 1 (sample)') RETURNING id`;
  await sql`INSERT INTO book_children (book_id, student_id) VALUES (${bk!.id}, ${a})`;
  await sql`UPDATE books SET status = 'published' WHERE id = ${bk!.id}`;
  return { parent, a, b, c, book: bk!.id, chapter: ch!.id };
}

/** Holds every audit insert (so a parent save waits uncommitted after its book_children statements). */
async function holdAudit() {
  const Z = actor(url, 'f1-audit-hold');
  const reserved = await Z.reserve();
  await reserved`BEGIN`;
  await reserved`LOCK TABLE audit_events IN SHARE MODE`;
  let open = true;
  return {
    /** Idempotent: also called from `finally`, so a failed test never leaves audit_events locked. */
    release: async () => {
      if (!open) return;
      open = false;
      await reserved`COMMIT`;
      reserved.release();
      await Z.end();
    },
  };
}

describe('F-1 v2: two concurrent PARENT saves of different child lists (per-book serialisation)', () => {
  it.each([
    ['first save A+B, second save A+C', 'b', 'c'],
    ['first save A+C, second save A+B', 'c', 'b'],
  ] as const)('%s: the final list is the second complete list, never the union', async (_l, first, second) => {
    const f = await family();
    const P1 = actor(url, 'f1-parent-1', { max: 2 });
    const P2 = actor(url, 'f1-parent-2', { max: 2 });
    const Z = await holdAudit();
    try {
      const save1 = settle(setBookStatus(P1, f.parent, f.book, { childIds: [f.a, f[first]] }));
      await untilWaiting(
        sql,
        'first parent save held at its audit insert (book_children already written)',
        'f1-parent-1',
        {
          relation: 'audit_events',
        },
      );
      const save2 = settle(setBookStatus(P2, f.parent, f.book, { childIds: [f.a, f[second]] }));
      // The second save must be waiting on the per-book advisory lock, held by the first save.
      await untilWaiting(
        sql,
        'second parent save waiting on the per-book advisory lock held by the first',
        'f1-parent-2',
        {
          advisory: true,
        },
        { blockedBy: 'f1-parent-1', settled: save2 },
      );
      expect(await pending(save2)).toBe(true);
      await Z.release();
      expect(await save1).toEqual({ ok: true, value: { ok: true } });
      expect(await save2).toEqual({ ok: true, value: { ok: true } });
      // One complete, serialised list (the later one); the first save's extra child was removed.
      expect(await kids(f.book)).toEqual([f.a, f[second]].sort());
      expect(await kids(f.book)).not.toContain(f[first]);
      expect(await audits(f.parent)).toBe(2);
    } finally {
      await Z.release();
      await P1.end();
      await P2.end();
    }
  });

  it('a genuine removal by the second save is kept (A+B then A only): replacement semantics unchanged', async () => {
    const f = await family();
    const P1 = actor(url, 'f1-parent-1', { max: 2 });
    const P2 = actor(url, 'f1-parent-2', { max: 2 });
    const Z = await holdAudit();
    try {
      const save1 = settle(setBookStatus(P1, f.parent, f.book, { childIds: [f.a, f.b] }));
      await untilWaiting(sql, 'first parent save held at its audit insert', 'f1-parent-1', {
        relation: 'audit_events',
      });
      const save2 = settle(setBookStatus(P2, f.parent, f.book, { childIds: [f.a] }));
      await untilWaiting(
        sql,
        'second save waiting on the per-book advisory lock',
        'f1-parent-2',
        { advisory: true },
        {
          blockedBy: 'f1-parent-1',
          settled: save2,
        },
      );
      await Z.release();
      expect((await save1).ok && (await save2).ok).toBe(true);
      expect(await kids(f.book)).toEqual([f.a]);
    } finally {
      await Z.release();
      await P1.end();
      await P2.end();
    }
  });

  it('saves of DIFFERENT books by the same parent do not wait for each other (the lock is per book)', async () => {
    const f = await family();
    // v3: the second book belongs to the SAME parent (Rev 2 used a second family by mistake).
    const [b2] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
      VALUES (${f.parent}, 'Second sample science book', 'science', 'chapter_files') RETURNING id`;
    await sql`INSERT INTO book_chapters (book_id, number, title) VALUES (${b2!.id}, 1, 'Chapter 1 (sample)')`;
    await sql`INSERT INTO book_children (book_id, student_id) VALUES (${b2!.id}, ${f.a})`;
    await sql`UPDATE books SET status = 'published' WHERE id = ${b2!.id}`;
    const g = { parent: f.parent, book: b2!.id, a: f.a, c: f.c };
    const P1 = actor(url, 'f1-parent-1', { max: 2 });
    const P2 = actor(url, 'f1-parent-2', { max: 2 });
    const Z = await holdAudit();
    try {
      const save1 = settle(setBookStatus(P1, f.parent, f.book, { childIds: [f.a, f.b] }));
      await untilWaiting(sql, 'first save held at its audit insert', 'f1-parent-1', { relation: 'audit_events' });
      const save2 = settle(setBookStatus(P2, g.parent, g.book, { childIds: [g.a, g.c] }));
      // The other book's save reaches its own audit insert (held by Z, not by the first save).
      await untilWaiting(
        sql,
        'other-book save reached its audit insert (blocked only by the audit hold)',
        'f1-parent-2',
        {
          relation: 'audit_events',
        },
        { blockedBy: 'f1-audit-hold', settled: save2 },
      );
      expect((await lockWaits(sql)).filter((w) => w.app === 'f1-parent-2' && w.locktype === 'advisory')).toEqual([]);
      await Z.release();
      expect((await save1).ok && (await save2).ok).toBe(true);
      expect(await kids(g.book)).toEqual([g.a, g.c].sort());
    } finally {
      await Z.release();
      await P1.end();
      await P2.end();
    }
  });
});

describe('F-1 v3: setBookStatus and setBookChapters on the SAME book share the per-book lock', () => {
  /** A parent, two children, a published single-PDF book given to the first, split into CHAPTERS. */
  async function pdfFamily() {
    const parent = await createAdult(sql, 'parent');
    const a = await createChild(sql, parent);
    const b = await createChild(sql, parent);
    await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id IN (${a}, ${b})`;
    const book = await singlePdfBook(sql, parent, [a]);
    return { parent, a, b, book };
  }
  const liveChapters = async (book: string) =>
    (
      await sql<Array<{ title: string }>>`
      SELECT title FROM book_chapters WHERE book_id = ${book} AND archived_at IS NULL ORDER BY number`
    ).map((r) => r.title);
  const auditOrder = async (parent: string) =>
    (
      await sql<Array<{ event_type: string }>>`
      SELECT event_type FROM audit_events WHERE actor_id = ${parent} AND event_type IN ('BOOK_CHANGED', 'BOOK_SPLIT')
      ORDER BY id`
    ).map((r) => r.event_type);

  it.each([
    ['setBookStatus first, setBookChapters second', 'status'],
    ['setBookChapters first, setBookStatus second', 'chapters'],
  ] as const)(
    '%s: the second waits on the advisory lock held by the first; both commit, in that order',
    async (_l, first) => {
      const f = await pdfFamily();
      const before = await auditOrder(f.parent); // the fixture's own split
      const P1 = actor(url, 'f1-parent-1', { max: 2 });
      const P2 = actor(url, 'f1-parent-2', { max: 2 });
      const status = (p: Pg) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.b] });
      const chapters = (p: Pg) =>
        setBookChapters(p, f.parent, f.book, { chapters: RESPLIT, method: 'manual', pageOffset: null });
      const Z = await holdAudit();
      try {
        const op1 = settle(first === 'status' ? status(P1) : chapters(P1));
        await untilWaiting(sql, `first operation (${first}) held at its audit insert`, 'f1-parent-1', {
          relation: 'audit_events',
        });
        const op2 = settle(first === 'status' ? chapters(P2) : status(P2));
        await untilWaiting(
          sql,
          'second operation waiting on the per-book advisory lock held by the first',
          'f1-parent-2',
          {
            advisory: true,
          },
          { blockedBy: 'f1-parent-1', settled: op2 },
        );
        expect(await pending(op2)).toBe(true);
        await Z.release();
        expect(await op1).toEqual({ ok: true, value: { ok: true } });
        expect(await op2).toEqual({ ok: true, value: { ok: true } });
        expect(await kids(f.book)).toEqual([f.a, f.b].sort());
        expect(await liveChapters(f.book)).toEqual(RESPLIT.map((c) => c.title));
        const order = (await auditOrder(f.parent)).slice(before.length);
        expect(order).toEqual(first === 'status' ? ['BOOK_CHANGED', 'BOOK_SPLIT'] : ['BOOK_SPLIT', 'BOOK_CHANGED']);
      } finally {
        await Z.release();
        await P1.end();
        await P2.end();
      }
    },
  );
});

describe.skipIf(FILES.length === 0)(
  'F-1: parent child-list save vs a TEACHER concept-diagram write (proposal v6)',
  () => {
    async function withTeacher() {
      const f = await family();
      const teacher = await createAdult(sql, 'teacher');
      const sa = await createAdult(sql, 'superadmin');
      await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${teacher}, 'self_registered', 'approved', ${['science']}, ${[5]}, ${sa}, now())`;
      await activeLink(sql, { teacher, child: f.a, parent: f.parent, subjects: ['science'] });
      const [d] = await sql<{ id: string }[]>`SELECT concept_diagram_new_draft(${f.chapter}, ${teacher}) AS id`;
      await sql`INSERT INTO concept_nodes (diagram_id, node_key, parent_key, position, title, explanation)
              VALUES (${d!.id}, 'c', NULL, 0, 'Centre', 'x'), (${d!.id}, 'a', 'c', 0, 'Idea', 'x')`;
      return { ...f, teacher, draft: d!.id };
    }
    const input = {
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
        {
          id: 'a',
          parentId: 'c',
          position: 0,
          title: 'Teacher idea',
          explanation: 'x',
          example: null,
          source: null,
          linkLabel: null,
        },
      ],
      links: [],
      sourceNote: null,
    };

    it('[parent first] UNCHANGED child list held uncommitted: the teacher save is not blocked and succeeds', async () => {
      const f = await withTeacher();
      const P = actor(url, 'f1-parent-1', { max: 2 });
      const T = actor(url, 'f1-teacher', { max: 2 });
      const Z = await holdAudit();
      try {
        const parentSave = settle(setBookStatus(P, f.parent, f.book, { childIds: [f.a] }));
        await untilWaiting(sql, 'parent save held at its audit insert', 'f1-parent-1', { relation: 'audit_events' });
        // The teacher's save completes while the parent's transaction is still open and waiting:
        expect(
          await completesWithoutWaiting(
            sql,
            'teacher save while the parent save is open',
            'f1-teacher',
            saveDraft(T, f.teacher, f.chapter, input),
          ),
        ).toEqual({ ok: true, value: null });
        await untilWaiting(sql, 'parent save STILL uncommitted after the teacher save returned', 'f1-parent-1', {
          relation: 'audit_events',
        });
        await Z.release();
        expect(await parentSave).toEqual({ ok: true, value: { ok: true } });
        expect(await kids(f.book)).toEqual([f.a]);
      } finally {
        await Z.release();
        await P.end();
        await T.end();
      }
    });

    it('[parent first] a REAL removal: the teacher save waits on the removed row, then is refused (scope lost)', async () => {
      const f = await withTeacher();
      const P = actor(url, 'f1-parent-1', { max: 2 });
      const T = actor(url, 'f1-teacher', { max: 2 });
      const Z = await holdAudit();
      try {
        const parentSave = settle(setBookStatus(P, f.parent, f.book, { childIds: [], publish: false }));
        await untilWaiting(sql, 'parent removal held at its audit insert', 'f1-parent-1', { relation: 'audit_events' });
        const teacherSave = settle(saveDraft(T, f.teacher, f.chapter, input));
        await untilWaiting(
          sql,
          "teacher save waiting on a row lock held by the parent's removal",
          'f1-teacher',
          { row: true },
          {
            blockedBy: 'f1-parent-1',
            settled: teacherSave,
          },
        );
        await Z.release();
        expect(await parentSave).toEqual({ ok: true, value: { ok: true } });
        // New local implementation's result shape: the database refusal (42501) maps to not_found.
        expect(await teacherSave).toEqual({ ok: true, value: { ok: false, error: 'not_found', detail: undefined } });
        expect(await kids(f.book)).toEqual([]);
      } finally {
        await Z.release();
        await P.end();
        await T.end();
      }
    });

    it('[teacher first] teacher write open; parent saves the UNCHANGED list: the parent does not wait', async () => {
      const f = await withTeacher();
      const Y = actor(url, 'f1-teacher-raw');
      const P = actor(url, 'f1-parent-1', { max: 2 });
      const y = await Y.reserve();
      try {
        await y`BEGIN`;
        // A genuine teacher draft write: the v6 trigger takes the authorisation locks (FOR SHARE).
        await y`UPDATE concept_nodes SET title = 'Teacher edit' WHERE diagram_id = ${f.draft} AND node_key = 'a'`;
        expect(
          await completesWithoutWaiting(
            sql,
            'parent unchanged-list save while the teacher write is open',
            'f1-parent-1',
            setBookStatus(P, f.parent, f.book, { childIds: [f.a] }),
          ),
        ).toEqual({ ok: true });
        await assertNotWaiting(sql, 'the teacher transaction is not waiting on the parent', 'f1-teacher-raw');
        await y`COMMIT`;
        expect(
          (await sql`SELECT title FROM concept_nodes WHERE diagram_id = ${f.draft} AND node_key = 'a'`)[0]!.title,
        ).toBe('Teacher edit');
      } finally {
        y.release();
        await Y.end();
        await P.end();
      }
    });

    it('[teacher first] teacher write open; parent REMOVES the child: the parent waits for the teacher, then commits', async () => {
      const f = await withTeacher();
      const Y = actor(url, 'f1-teacher-raw');
      const P = actor(url, 'f1-parent-1', { max: 2 });
      const y = await Y.reserve();
      try {
        await y`BEGIN`;
        await y`UPDATE concept_nodes SET title = 'Teacher edit' WHERE diagram_id = ${f.draft} AND node_key = 'a'`;
        const parentSave = settle(setBookStatus(P, f.parent, f.book, { childIds: [], publish: false }));
        await untilWaiting(
          sql,
          "parent removal waiting on the teacher's FOR SHARE row lock",
          'f1-parent-1',
          { row: true },
          {
            blockedBy: 'f1-teacher-raw',
            settled: parentSave,
          },
        );
        await y`COMMIT`;
        expect(await parentSave).toEqual({ ok: true, value: { ok: true } });
        expect(await kids(f.book)).toEqual([]);
      } finally {
        y.release();
        await Y.end();
        await P.end();
      }
    });
  },
);

describe('F-1 sequential behaviour (unchanged from Rev 1)', () => {
  it('add, remove, save unchanged: rows match the chosen list; an unchanged row keeps its identity (ctid); one audit per save', async () => {
    const f = await family();
    const ctid = async (s: string) =>
      (await sql`SELECT ctid::text AS t FROM book_children WHERE book_id = ${f.book} AND student_id = ${s}`)[0]?.t;
    const before = await ctid(f.a);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] })).toEqual({ ok: true });
    expect(await ctid(f.a)).toBe(before); // not deleted and re-inserted
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.b] })).toEqual({ ok: true });
    expect(await kids(f.book)).toEqual([f.b]);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.b] })).toEqual({ ok: true });
    expect(await kids(f.book)).toEqual([f.b]);
    expect(await audits(f.parent)).toBe(3);
  });

  it("another parent's child is still refused, and nothing changes", async () => {
    const f = await family();
    const other = await createAdult(sql, 'parent');
    const stranger = await createChild(sql, other);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, stranger] })).toEqual({
      ok: false,
      reason: 'children',
    });
    expect(await kids(f.book)).toEqual([f.a]);
  });
});
