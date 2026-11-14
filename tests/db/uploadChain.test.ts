import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookRevision } from '@/server/bookFormTokens';
import { createChapterBook, finishChapter, setBookStatus, startChapter, type FormRevision } from '@/server/books';
import { freshDatabase, type Pg } from './concurrency';
import { createAdult, createChild } from './helpers';
import { RD1_BOOK_REVISIONS_SQL } from './rd1Sql';

/**
 * Q2 (PO direction 14 Nov 2026): the add-chapters upload flow is a chain. Each step that changes
 * the book (start a chapter, finish a chapter, publish) must present the revision the previous
 * step produced, and returns the revision it produced, read inside its own transaction. A change
 * made to the book from anywhere else at any point breaks the chain: the next step is refused and
 * writes nothing. Synthetic data; throw-away database with the book_revisions candidate.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  db = await freshDatabase('chain', RD1_BOOK_REVISIONS_SQL);
  sql = db.sql;
});
afterAll(async () => db?.drop());

async function setup() {
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  for (const k of [a, b]) await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const made = await createChapterBook(sql, parent, {
    title: 'Chain book (sample)',
    subject: 'science',
    childIds: [a],
  });
  if (!made.ok || !made.id) throw new Error('fixture: book not created');
  return { parent, a, b, book: made.id };
}
/** One stored file attached to an unfinished chapter (the upload itself is not what is tested here). */
async function attachFile(parent: string, chapter: string): Promise<string> {
  const [f] = await sql<{ id: string }[]>`
    INSERT INTO stored_files (owner_id, purpose, media_type, byte_size, sha256, file_name, body)
    VALUES (${parent}, 'book', 'application/pdf', 4, sha256(${chapter}::bytea), 'sample.pdf', 'demo'::bytea)
    RETURNING id`;
  await sql`INSERT INTO book_chapter_files (chapter_id, file_id, position) VALUES (${chapter}, ${f!.id}, 1)`;
  return f!.id;
}
const state = async (book: string, parent: string) =>
  (
    await sql<{ h: string }[]>`SELECT md5(concat_ws('|',
      (SELECT concat_ws(',', status, archived_at) FROM books WHERE id = ${book}),
      (SELECT string_agg(concat_ws(',', number, title, complete), ';' ORDER BY number) FROM book_chapters WHERE book_id = ${book}),
      (SELECT string_agg(student_id::text, ',' ORDER BY student_id) FROM book_children WHERE book_id = ${book}),
      (SELECT count(*) FROM audit_events WHERE actor_id = ${parent}))) AS h`
  )[0]!.h;
const input = (n: number) => ({ number: n, title: `Chapter ${n} (sample)`, description: '', origin: 'typed' as const });

describe.skipIf(RD1_BOOK_REVISIONS_SQL.length === 0)('upload chain (Q2)', () => {
  it('an unbroken chain: every step returns the next revision, and the last link publishes', async () => {
    const f = await setup();
    const form: FormRevision = { revision: await bookRevision(sql, f.book) };
    expect(form.revision).toBe('0');
    const seen: string[] = [];
    for (const n of [1, 2]) {
      const s = await startChapter(sql, f.parent, f.book, input(n), new Date(), form);
      if (!s.ok) throw new Error(`start refused: ${JSON.stringify(s)}`);
      seen.push(form.next!);
      form.revision = form.next!;
      const file = await attachFile(f.parent, s.chapterId);
      const done = await finishChapter(sql, f.parent, s.chapterId, [file], new Date(), { ...form, bookId: f.book });
      expect(done).toEqual({ ok: true });
      // finishChapter was given a copy: read the revision it produced the way the action does.
      form.revision = await bookRevision(sql, f.book);
      seen.push(form.revision!);
    }
    expect(seen).toEqual(['1', '2', '3', '4']); // strictly increasing, one per step
    expect(await setBookStatus(sql, f.parent, f.book, { publish: true }, new Date(), form)).toEqual({ ok: true });
    expect((await sql`SELECT status FROM books WHERE id = ${f.book}`)[0]!.status).toBe('published');
  });

  it('the revision handed to the caller is the one made by THAT step, even if another change follows at once', async () => {
    const f = await setup();
    const form: FormRevision = { revision: '0' };
    const s = await startChapter(sql, f.parent, f.book, input(1), new Date(), form);
    expect(s.ok).toBe(true);
    expect(form.next).toBe('1');
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] }); // "another tab", straight after
    expect(await bookRevision(sql, f.book)).toBe('2');
    expect(form.next).toBe('1'); // not '2': the chain does not silently absorb the other change
  });

  it('a change in another tab BETWEEN two chapters breaks the chain: the next start is refused, nothing written', async () => {
    const f = await setup();
    const form: FormRevision = { revision: '0' };
    const s = await startChapter(sql, f.parent, f.book, input(1), new Date(), form);
    if (!s.ok) throw new Error('fixture');
    const file = await attachFile(f.parent, s.chapterId);
    const fin: FormRevision & { bookId: string } = { revision: form.next!, bookId: f.book };
    expect(await finishChapter(sql, f.parent, s.chapterId, [file], new Date(), fin)).toEqual({ ok: true });
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] }); // another tab changes who can read it
    const before = await state(f.book, f.parent);
    expect(await startChapter(sql, f.parent, f.book, input(2), new Date(), { revision: fin.next! })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(await state(f.book, f.parent)).toBe(before);
  });

  it('a change in another tab DURING a chapter upload: finishing that chapter is refused; it stays unfinished and unreadable', async () => {
    const f = await setup();
    const form: FormRevision = { revision: '0' };
    const s = await startChapter(sql, f.parent, f.book, input(1), new Date(), form);
    if (!s.ok) throw new Error('fixture');
    const file = await attachFile(f.parent, s.chapterId);
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.b] });
    const before = await state(f.book, f.parent);
    expect(
      await finishChapter(sql, f.parent, s.chapterId, [file], new Date(), { revision: form.next!, bookId: f.book }),
    ).toEqual({ ok: false, reason: 'stale' });
    expect(await state(f.book, f.parent)).toBe(before);
    expect((await sql`SELECT complete FROM book_chapters WHERE id = ${s.chapterId}`)[0]!.complete).toBe(false);
  });

  it('a change in another tab just before the final publish: the book is NOT published', async () => {
    const f = await setup();
    const form: FormRevision = { revision: '0' };
    const s = await startChapter(sql, f.parent, f.book, input(1), new Date(), form);
    if (!s.ok) throw new Error('fixture');
    const file = await attachFile(f.parent, s.chapterId);
    const fin: FormRevision & { bookId: string } = { revision: form.next!, bookId: f.book };
    await finishChapter(sql, f.parent, s.chapterId, [file], new Date(), fin);
    await setBookStatus(sql, f.parent, f.book, { childIds: [f.a, f.b] });
    expect(await setBookStatus(sql, f.parent, f.book, { publish: true }, new Date(), { revision: fin.next! })).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect((await sql`SELECT status FROM books WHERE id = ${f.book}`)[0]!.status).toBe('draft');
  });

  it('two uploads to the same book at once: the second tab is stopped at its next step', async () => {
    const f = await setup();
    const tab1: FormRevision = { revision: '0' };
    const tab2: FormRevision = { revision: '0' };
    expect((await startChapter(sql, f.parent, f.book, input(1), new Date(), tab1)).ok).toBe(true);
    expect(await startChapter(sql, f.parent, f.book, input(2), new Date(), tab2)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect((await sql`SELECT count(*)::int AS n FROM book_chapters WHERE book_id = ${f.book}`)[0]!.n).toBe(1);
  });

  it('a finish token for another book is refused as not found', async () => {
    const f = await setup();
    const g = await setup();
    const form: FormRevision = { revision: '0' };
    const s = await startChapter(sql, f.parent, f.book, input(1), new Date(), form);
    if (!s.ok) throw new Error('fixture');
    const file = await attachFile(f.parent, s.chapterId);
    expect(
      await finishChapter(sql, f.parent, s.chapterId, [file], new Date(), { revision: form.next!, bookId: g.book }),
    ).toEqual({ ok: false, reason: 'not_found' });
  });
});
