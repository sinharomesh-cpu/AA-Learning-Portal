import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RD1_BOOK_REVISIONS_SQL } from './rd1Sql';
import { bookRevision } from '@/server/bookFormTokens';
import { editChapter, setBookChapters, setBookStatus } from '@/server/books';
import { singlePdfBook } from './bookFixtures';
import { createAdult, createChild } from './helpers';
import { freshDatabase, type Pg } from './concurrency';

/**
 * Rev 5 stale-form protection, revision part (NEW LOCAL IMPLEMENTATION): with the local candidate
 * book_revisions table (AA_RD1_BOOK_REVISIONS_SQL), every successful book change moves the revision
 * forward under the per-book lock; a form rendered at an older revision is refused inside the
 * transaction, before any write or audit; A -> B -> A is stale. Without the table nothing changes
 * for existing behaviour. Synthetic data only.
 */
const REV = RD1_BOOK_REVISIONS_SQL;

beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});

async function family(sql: Pg) {
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  for (const k of [a, b]) await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const book = await singlePdfBook(sql, parent, [a]);
  return { parent, a, b, book };
}
const state = async (sql: Pg, book: string, parent: string) =>
  (
    await sql<{ h: string }[]>`
      SELECT md5(concat_ws('|',
        (SELECT string_agg(student_id::text, ',' ORDER BY student_id) FROM book_children WHERE book_id = ${book}),
        (SELECT concat_ws(',', status, archived_at, split) FROM books WHERE id = ${book}),
        (SELECT string_agg(concat_ws(',', id, number, title, archived_at), ';' ORDER BY id) FROM book_chapters WHERE book_id = ${book}),
        (SELECT count(*) FROM audit_events WHERE actor_id = ${parent}))) AS h`
  )[0]!.h;

describe.skipIf(REV.length === 0)('stale book forms with the book_revisions candidate', () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let sql: Pg;
  beforeAll(async () => {
    db = await freshDatabase('stale', REV);
    sql = db.sql;
  });
  afterAll(async () => db?.drop());

  it('each successful change moves the revision forward; a refused change does not', async () => {
    const f = await family(sql);
    const r0 = await bookRevision(sql, f.book);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] })).toEqual({ ok: true });
    const r1 = await bookRevision(sql, f.book);
    expect(BigInt(r1!)).toBeGreaterThan(BigInt(r0!));
    expect((await setBookStatus(sql, f.parent, f.book, { childIds: ['not-a-child'] })).ok).toBe(false);
    expect(await bookRevision(sql, f.book)).toBe(r1);
  });

  it('A -> B -> A: a form rendered at A is stale; nothing written, no audit', async () => {
    const f = await family(sql);
    const atA = await bookRevision(sql, f.book);
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] }); // B
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.a] }); // back to A's children
    const before = await state(sql, f.book, f.parent);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.b] }, new Date(), { revision: atA })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(await state(sql, f.book, f.parent)).toBe(before);
  });

  it('the current revision is accepted, once; the same form again is stale', async () => {
    const f = await family(sql);
    const rev = await bookRevision(sql, f.book);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] }, new Date(), { revision: rev })).toEqual(
      {
        ok: true,
      },
    );
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a] }, new Date(), { revision: rev })).toEqual({
      ok: false,
      reason: 'stale',
    });
  });

  it('chapter split and chapter edit forms are protected the same way', async () => {
    const f = await family(sql);
    const rev = await bookRevision(sql, f.book);
    await setBookStatus(sql, f.parent, f.book, { publish: true });
    const before = await state(sql, f.book, f.parent);
    const chapters = [{ number: 1, title: 'All', firstPage: 3, lastPage: 20, origin: 'typed' }];
    expect(
      await setBookChapters(sql, f.parent, f.book, { chapters, method: 'manual' }, new Date(), { revision: rev }),
    ).toEqual({
      ok: false,
      reason: 'stale',
    });
    const [c] = await sql<
      { id: string }[]
    >`SELECT id FROM book_chapters WHERE book_id = ${f.book} AND archived_at IS NULL ORDER BY number LIMIT 1`;
    expect(
      await editChapter(sql, f.parent, c!.id, { number: 1, title: 'Renamed' }, new Date(), {
        revision: rev,
        bookId: f.book,
      }),
    ).toEqual({ ok: false, reason: 'stale' });
    expect(await state(sql, f.book, f.parent)).toBe(before);
  });

  it('a form issued before the table existed (no revision) is stale once the table exists', async () => {
    const f = await family(sql);
    expect(await setBookStatus(sql, f.parent, f.book, { publish: true }, new Date(), { revision: null })).toEqual({
      ok: false,
      reason: 'stale',
    });
  });
});

describe('without the book_revisions candidate: protected changes fail closed (Q1, PO direction 14 Nov 2026)', () => {
  let db: Awaited<ReturnType<typeof freshDatabase>>;
  let sql: Pg;
  beforeAll(async () => {
    db = await freshDatabase('nostale');
    sql = db.sql;
  });
  afterAll(async () => db?.drop());

  it('no revision can be read, so any form-protected change is refused and nothing is written', async () => {
    const f = await family(sql);
    expect(await bookRevision(sql, f.book)).toBeNull();
    const before = await state(sql, f.book, f.parent);
    for (const revision of [null, '0', '3']) {
      expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] }, new Date(), { revision })).toEqual({
        ok: false,
        reason: 'stale',
      });
    }
    expect(await state(sql, f.book, f.parent)).toBe(before);
  });

  it('a server-side call that is not a form (no token) is unchanged by this rule', async () => {
    const f = await family(sql);
    expect(await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] })).toEqual({ ok: true });
  });
});
