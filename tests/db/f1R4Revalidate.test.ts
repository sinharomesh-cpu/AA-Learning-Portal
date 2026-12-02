import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveChapter, setBookChapters, setBookStatus, startChapter } from '@/server/books';
import { CHAPTERS, RESPLIT, singlePdfBook } from './bookFixtures';
import { createAdult, createChild } from './helpers';
import { actor, freshDatabase, pending, settle, untilWaiting, type Pg } from './concurrency';

/**
 * F1-R4 (BA review of Rev 3, item 1): every parent book transaction takes the per-book lock FIRST
 * and only then checks the parent, the book's ownership and state, and the children's eligibility,
 * in the same transaction, before any write. An operation that waited behind a change that
 * invalidates its checks is refused and changes nothing.
 *
 * GENUINE two-session tests (one pool per parent operation; a third session only holds the first
 * operation at a chosen statement, and is released before the second one proceeds). Every wait is
 * an observed lock state. The last block runs with the database default set to REPEATABLE READ, to
 * show that the explicit READ COMMITTED of the book transactions keeps the serialised behaviour.
 * Synthetic data only; throw-away databases.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';
beforeAll(async () => {
  db = await freshDatabase('f1r4');
  sql = db.sql;
  url = db.url;
});
afterAll(async () => db?.drop());

const kids = async (s: Pg, book: string) =>
  (
    await s<Array<{ s: string }>>`SELECT student_id::text AS s FROM book_children WHERE book_id = ${book} ORDER BY 1`
  ).map((r) => r.s);
const audits = async (s: Pg, parent: string, type: string) =>
  (await s`SELECT count(*)::int AS n FROM audit_events WHERE event_type = ${type} AND actor_id = ${parent}`)[0]!
    .n as number;
const bookRow = async (s: Pg, book: string) =>
  (await s`SELECT status, archived_at IS NOT NULL AS archived FROM books WHERE id = ${book}`)[0];
const liveChapters = async (s: Pg, book: string) =>
  (
    await s<
      Array<{ title: string }>
    >`SELECT title FROM book_chapters WHERE book_id = ${book} AND archived_at IS NULL ORDER BY number`
  ).map((r) => r.title);

/** A parent, three children, and a chapter-files book (one complete chapter) given to the first child. */
async function family(s: Pg, status: 'published' | 'draft' = 'published') {
  const parent = await createAdult(s, 'parent');
  const [a, b, c] = [await createChild(s, parent), await createChild(s, parent), await createChild(s, parent)];
  for (const k of [a, b, c]) await s`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const [bk] = await s<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${parent}, 'Sample science book', 'science', 'chapter_files') RETURNING id`;
  const [ch] = await s<{ id: string }[]>`
    INSERT INTO book_chapters (book_id, number, title, complete) VALUES (${bk!.id}, 1, 'Chapter 1 (sample)', true) RETURNING id`;
  await s`INSERT INTO book_children (book_id, student_id) VALUES (${bk!.id}, ${a})`;
  await s`UPDATE books SET status = ${status} WHERE id = ${bk!.id}`;
  return { parent, a, b, c, book: bk!.id, chapter: ch!.id };
}

/** Holds one lock in a third session until released (idempotent release, also called in `finally`). */
async function hold(u: string, statement: string) {
  const H = actor(u, 'r4-hold');
  const h = await H.reserve();
  await h`BEGIN`;
  await h.unsafe(statement);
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

/**
 * First operation held at a chosen statement; second operation observed waiting on the per-book
 * advisory lock held by the first; then the hold is released. Returns both results.
 */
async function serialised<A, B>(
  u: string,
  holdStatement: string,
  heldAt: { relation: string },
  first: (p: Pg) => Promise<A>,
  second: (p: Pg) => Promise<B>,
  between?: () => Promise<void>,
) {
  const P1 = actor(u, 'r4-first', { max: 2 });
  const P2 = actor(u, 'r4-second', { max: 2 });
  const Z = await hold(u, holdStatement);
  try {
    const op1 = settle(first(P1));
    await untilWaiting(sql, `first operation held at ${heldAt.relation}`, 'r4-first', heldAt, { settled: op1 });
    const op2 = settle(second(P2));
    await untilWaiting(
      sql,
      'second operation waiting on the per-book advisory lock held by the first',
      'r4-second',
      { advisory: true },
      {
        blockedBy: 'r4-first',
        settled: op2,
      },
    );
    expect(await pending(op2)).toBe(true);
    if (between) await between();
    await Z.release();
    return { first: await op1, second: await op2 };
  } finally {
    await Z.release();
    await P1.end();
    await P2.end();
  }
}
const AUDIT_HOLD = 'LOCK TABLE audit_events IN SHARE MODE';

describe('F1-R4: an operation that waited behind an invalidating change is refused and changes nothing', () => {
  it('archive (first) vs child-list update (second): the update is refused; children unchanged', async () => {
    const f = await family(sql);
    const r = await serialised(
      url,
      AUDIT_HOLD,
      { relation: 'audit_events' },
      (p) => setBookStatus(p, f.parent, f.book, { archive: true }),
      (p) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.b] }),
    );
    expect(r.first).toEqual({ ok: true, value: { ok: true } });
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'not_found' } });
    expect(await kids(sql, f.book)).toEqual([f.a]);
    expect(await audits(sql, f.parent, 'BOOK_CHANGED')).toBe(1); // the archive only
  });

  it('archive (first) vs chapter split (second): the split is refused; chapters unchanged', async () => {
    const parent = await createAdult(sql, 'parent');
    const a = await createChild(sql, parent);
    await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${a}`;
    const book = await singlePdfBook(sql, parent, [a]);
    const splitsBefore = await audits(sql, parent, 'BOOK_SPLIT');
    const r = await serialised(
      url,
      AUDIT_HOLD,
      { relation: 'audit_events' },
      (p) => setBookStatus(p, parent, book, { archive: true }),
      (p) => setBookChapters(p, parent, book, { chapters: RESPLIT, method: 'manual', pageOffset: null }),
    );
    expect(r.first).toEqual({ ok: true, value: { ok: true } });
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'not_found' } });
    expect(await liveChapters(sql, book)).toEqual(CHAPTERS.map((c) => c.title));
    expect(await audits(sql, parent, 'BOOK_SPLIT')).toBe(splitsBefore);
  });

  it('archive (first) vs unpublish (second): refused; the book stays published and archived', async () => {
    const f = await family(sql);
    const r = await serialised(
      url,
      AUDIT_HOLD,
      { relation: 'audit_events' },
      (p) => setBookStatus(p, f.parent, f.book, { archive: true }),
      (p) => setBookStatus(p, f.parent, f.book, { publish: false }),
    );
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'not_found' } });
    expect(await bookRow(sql, f.book)).toEqual({ status: 'published', archived: true });
  });

  it('archive (first) vs adding a chapter (second): refused; no chapter is created', async () => {
    const f = await family(sql);
    const r = await serialised(
      url,
      AUDIT_HOLD,
      { relation: 'audit_events' },
      (p) => setBookStatus(p, f.parent, f.book, { archive: true }),
      (p) => startChapter(p, f.parent, f.book, { number: 2, title: 'Chapter 2 (sample)' }),
    );
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'not_found' } });
    expect((await sql`SELECT count(*)::int AS n FROM book_chapters WHERE book_id = ${f.book}`)[0]!.n).toBe(1);
  });

  it('removing every child (first) vs publish (second, draft book): publish re-counts and is refused', async () => {
    const f = await family(sql, 'draft');
    const r = await serialised(
      url,
      AUDIT_HOLD,
      { relation: 'audit_events' },
      (p) => setBookStatus(p, f.parent, f.book, { childIds: [] }),
      (p) => setBookStatus(p, f.parent, f.book, { publish: true }),
    );
    expect(r.first).toEqual({ ok: true, value: { ok: true } });
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'invalid' } });
    expect(await bookRow(sql, f.book)).toEqual({ status: 'draft', archived: false });
  });

  it('archiving the only chapter (first) vs publish (second, draft book): publish is refused', async () => {
    const f = await family(sql, 'draft');
    // archiveChapter writes no audit row: it is held at its chapter UPDATE instead.
    const r = await serialised(
      url,
      'LOCK TABLE book_chapters IN SHARE MODE',
      { relation: 'book_chapters' },
      (p) => archiveChapter(p, f.parent, f.chapter),
      (p) => setBookStatus(p, f.parent, f.book, { publish: true }),
    );
    expect(r.first).toEqual({ ok: true, value: { ok: true } });
    expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'invalid' } });
    expect(await bookRow(sql, f.book)).toEqual({ status: 'draft', archived: false });
  });

  it('the parent is suspended while the second save waits: the suspension waits for the first save; the second is refused', async () => {
    const f = await family(sql);
    const X = actor(url, 'r4-admin');
    try {
      let suspension: Promise<unknown> = Promise.resolve();
      const r = await serialised(
        url,
        AUDIT_HOLD,
        { relation: 'audit_events' },
        (p) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.b] }),
        (p) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.c] }),
        async () => {
          suspension = settle(X`UPDATE accounts SET status = 'suspended' WHERE id = ${f.parent}`);
          // The first save holds the parent row FOR SHARE, so the suspension cannot commit under it.
          await untilWaiting(
            sql,
            "suspension waiting on the first save's FOR SHARE lock on the parent",
            'r4-admin',
            { row: true },
            {
              blockedBy: 'r4-first',
              settled: suspension,
            },
          );
        },
      );
      expect(await suspension).toMatchObject({ ok: true });
      expect(r.first).toEqual({ ok: true, value: { ok: true } });
      expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'not_allowed' } });
      expect(await kids(sql, f.book)).toEqual([f.a, f.b].sort()); // the first save only
    } finally {
      await X.end();
    }
  });

  it("a child's guardian link is revoked while the second save waits: the second save is refused", async () => {
    const f = await family(sql);
    const X = actor(url, 'r4-admin');
    try {
      const r = await serialised(
        url,
        AUDIT_HOLD,
        { relation: 'audit_events' },
        (p) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.b] }),
        (p) => setBookStatus(p, f.parent, f.book, { childIds: [f.a, f.c] }),
        async () => {
          await X`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE parent_id = ${f.parent} AND student_id = ${f.c}`;
        },
      );
      expect(r.second).toEqual({ ok: true, value: { ok: false, reason: 'children' } });
      expect(await kids(sql, f.book)).toEqual([f.a, f.b].sort());
    } finally {
      await X.end();
    }
  });
});

describe('F1-R4: the serialised behaviour does not depend on the database default isolation level', () => {
  let rr: Awaited<ReturnType<typeof freshDatabase>>;
  beforeAll(async () => {
    rr = await freshDatabase('f1r4rr');
    await rr.sql.unsafe(`ALTER DATABASE ${rr.name} SET default_transaction_isolation TO 'repeatable read'`);
  });
  afterAll(async () => rr?.drop());

  it('with default_transaction_isolation = repeatable read, two parent saves still end as the second complete list', async () => {
    const probe = actor(rr.url, 'r4-probe');
    try {
      expect((await probe`SHOW default_transaction_isolation`)[0]!.default_transaction_isolation).toBe(
        'repeatable read',
      );
    } finally {
      await probe.end();
    }
    const fresh = actor(rr.url, 'r4-fixture', { max: 2 }); // a new connection, so the new default applies to fixtures too
    try {
      const f = await family(fresh);
      const P1 = actor(rr.url, 'r4-first', { max: 2 });
      const P2 = actor(rr.url, 'r4-second', { max: 2 });
      const Z = await hold(rr.url, AUDIT_HOLD);
      try {
        const op1 = settle(setBookStatus(P1, f.parent, f.book, { childIds: [f.a, f.b] }));
        await untilWaiting(
          fresh,
          'first save held at its audit insert',
          'r4-first',
          { relation: 'audit_events' },
          { settled: op1 },
        );
        const op2 = settle(setBookStatus(P2, f.parent, f.book, { childIds: [f.a, f.c] }));
        await untilWaiting(
          fresh,
          'second save waiting on the per-book advisory lock',
          'r4-second',
          { advisory: true },
          {
            blockedBy: 'r4-first',
            settled: op2,
          },
        );
        await Z.release();
        expect(await op1).toEqual({ ok: true, value: { ok: true } });
        expect(await op2).toEqual({ ok: true, value: { ok: true } });
        expect(await kids(fresh, f.book)).toEqual([f.a, f.c].sort()); // never A+B+C
      } finally {
        await Z.release();
        await P1.end();
        await P2.end();
      }
    } finally {
      await fresh.end();
    }
  });
});
