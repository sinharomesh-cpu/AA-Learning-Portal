import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';
import { setBookChapters } from '@/server/books';
import { requestLesson } from '@/server/lessons';
import { CHAPTERS, singlePdfBook } from './bookFixtures';
import { activeLink, createAdult, createChild, uniq } from './helpers';
import { actor, freshDatabase, settle, untilWaiting, type Pg } from './concurrency';

/**
 * F-2 (RD-1, NEW LOCAL IMPLEMENTATION, 13 Nov 2026): re-splitting a single-PDF book keeps chapter
 * identity for an exact page-range match (number and title updated in place) and refuses, with no
 * change at all, to replace a chapter that anything uses: concept diagrams (any author, when the
 * dual-author candidate is installed), lessons (live or past), shared materials, homework. Lesson
 * requests and material shares lock the chapter FOR SHARE first, so a concurrent re-split and lesson
 * request are serialised (multi-session tests, observed lock states). Synthetic data only.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';
beforeAll(async () => {
  db = await freshDatabase('f2', FILES);
  sql = db.sql;
  url = db.url;
});
afterAll(async () => db?.drop());

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const START = new Date(Math.ceil(Date.now() / DAY) * DAY + 3 * DAY + 10 * 60 * MIN);

async function family() {
  const parent = await createAdult(sql, 'parent');
  const child = await createChild(sql, parent);
  await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${child}`;
  const t = await createAdult(sql, 'teacher');
  const sa = await createAdult(sql, 'superadmin');
  await sql`UPDATE accounts SET time_zone = 'UTC' WHERE id = ${t}`;
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t}, 'self_registered', 'approved', ${['science']}, ${[5]}, ${sa}, now())`;
  for (const d of [1, 2, 3, 4, 5, 6, 7])
    await sql`INSERT INTO teacher_usual_times (teacher_id, weekday, start_minute, end_minute) VALUES (${t}, ${d}, 0, 1440)`;
  await sql`INSERT INTO teacher_listings (public_id, teacher_id, hourly_offered, hourly_currency, hourly_rate_minor, hourly_minutes)
            VALUES (${`t-${uniq()}ab`}, ${t}, true, 'INR', 60000, 30)`;
  await activeLink(sql, { teacher: t, child, parent, subjects: ['science'] });
  const book = await singlePdfBook(sql, parent, [child]);
  return { parent, child, t, book };
}

const live = async (book: string) =>
  sql<Array<{ id: string; number: number; title: string; first_page: number; last_page: number }>>`
    SELECT id, number, title, first_page, last_page FROM book_chapters WHERE book_id = ${book} AND archived_at IS NULL ORDER BY number`;
const fingerprint = async (book: string) =>
  (
    await sql<{ h: string }[]>`
      SELECT md5(coalesce(string_agg(concat_ws(',', id, number, title, title_origin, archived_at, first_page, last_page), ';' ORDER BY id), ''))
             || (SELECT md5(concat_ws(',', split, method, page_offset)) FROM books WHERE id = ${book}) AS h
      FROM book_chapters WHERE book_id = ${book}`
  )[0]!.h;
const ask = (f: { parent: string; child: string; t: string }, chapterIds: string[], s = sql) =>
  requestLesson(s, f.parent, {
    childId: f.child,
    teacherId: f.t,
    subject: 'science',
    priceMinor: String(Math.floor((60000 * 30 * 2 + 60) / 120)),
    currency: 'INR',
    basis: 'listed',
    startsAt: START.toISOString(),
    minutes: '30',
    chapterIds,
  });
const split = (s: Pg, f: { parent: string; book: string }, chapters: unknown[]) =>
  setBookChapters(s, f.parent, f.book, { chapters, method: 'manual', pageOffset: null });

describe('F-2: chapter identity on re-split', () => {
  it('exact page ranges keep their ids; title and number change in place; only changed ranges are replaced', async () => {
    const f = await family();
    const [c1, c2] = await live(f.book);
    const r = await split(sql, f, [
      { number: 1, title: 'Plants (renamed)', firstPage: 3, lastPage: 10, origin: 'typed' },
      { number: 2, title: 'Water', firstPage: 11, lastPage: 15, origin: 'typed' },
      { number: 3, title: 'Air', firstPage: 16, lastPage: 20, origin: 'typed' },
    ]);
    expect(r).toEqual({ ok: true });
    const after = await live(f.book);
    expect(after[0]).toMatchObject({ id: c1!.id, title: 'Plants (renamed)', number: 1 });
    expect(after.map((c) => c.id)).not.toContain(c2!.id);
    expect((await sql`SELECT archived_at FROM book_chapters WHERE id = ${c2!.id}`)[0]!.archived_at).not.toBeNull();
    const audit =
      await sql`SELECT details FROM audit_events WHERE event_type = 'BOOK_SPLIT' AND actor_id = ${f.parent} ORDER BY occurred_at DESC LIMIT 1`;
    expect(audit[0]!.details).toMatchObject({ kept: 1, replaced: 1, chapters: 3 });
  });

  it('two kept chapters can swap numbers (same ranges): ids kept, no unique-index failure', async () => {
    const f = await family();
    const [c1, c2] = await live(f.book);
    expect(
      await split(sql, f, [
        { number: 2, title: CHAPTERS[0]!.title, firstPage: 3, lastPage: 10, origin: 'typed' },
        { number: 1, title: CHAPTERS[1]!.title, firstPage: 11, lastPage: 20, origin: 'typed' },
      ]),
    ).toEqual({ ok: true });
    const after = await live(f.book);
    expect(after.map((c) => [c.number, c.id])).toEqual([
      [1, c2!.id],
      [2, c1!.id],
    ]);
  });

  it('a chapter used in a lesson is never replaced: nothing changes, generic message category', async () => {
    const f = await family();
    const [c1] = await live(f.book);
    const lesson = await ask(f, [c1!.id]);
    expect(lesson.ok).toBe(true);
    const before = await fingerprint(f.book);
    expect(
      await split(sql, f, [
        { number: 1, title: 'Plants', firstPage: 3, lastPage: 8, origin: 'typed' },
        { number: 2, title: 'Water', firstPage: 9, lastPage: 20, origin: 'typed' },
      ]),
    ).toEqual({ ok: false, reason: 'in_use', use: 'lessons' });
    expect(await fingerprint(f.book)).toBe(before);
    // ... but its title and number can still change, because its range is the same.
    expect(
      await split(sql, f, [
        { number: 1, title: 'Plants and seeds', firstPage: 3, lastPage: 10, origin: 'typed' },
        { number: 2, title: 'Water', firstPage: 11, lastPage: 15, origin: 'typed' },
        { number: 3, title: 'Air', firstPage: 16, lastPage: 20, origin: 'typed' },
      ]),
    ).toEqual({ ok: true });
    expect((await live(f.book))[0]).toMatchObject({ id: c1!.id, title: 'Plants and seeds' });
  });

  it('a worksheet that names the chapter as its source also blocks (homework, fail-closed)', async () => {
    const f = await family();
    const [, c2] = await live(f.book);
    await sql`INSERT INTO worksheets (teacher_id, kind, title, grade, board, subject, source_chapter_id)
              VALUES (${f.t}, 'exercise', 'Sample worksheet', 5, 'CBSE', 'science', ${c2!.id})`;
    const before = await fingerprint(f.book);
    expect(await split(sql, f, [{ number: 1, title: 'All', firstPage: 3, lastPage: 20, origin: 'typed' }])).toEqual({
      ok: false,
      reason: 'in_use',
      use: 'homework',
    });
    expect(await fingerprint(f.book)).toBe(before);
  });

  it.skipIf(FILES.length === 0)(
    'a chapter with any concept diagram (even an unpublished draft) is not replaced',
    async () => {
      const f = await family();
      const [c1] = await live(f.book);
      await sql`SELECT concept_diagram_new_draft(${c1!.id}, ${f.parent})`;
      const before = await fingerprint(f.book);
      expect(await split(sql, f, [{ number: 1, title: 'All', firstPage: 3, lastPage: 20, origin: 'typed' }])).toEqual({
        ok: false,
        reason: 'in_use',
        use: 'diagrams',
      });
      expect(await fingerprint(f.book)).toBe(before);
    },
  );
});

describe('F-2: re-split vs lesson request (compatible locks, genuine sessions)', () => {
  /** Holds every audit insert so the first operation waits uncommitted at its audit write. */
  async function holdAudit() {
    const Z = actor(url, 'f2-audit-hold');
    const r = await Z.reserve();
    await r`BEGIN`;
    await r`LOCK TABLE audit_events IN SHARE MODE`;
    let open = true;
    return {
      release: async () => {
        if (!open) return;
        open = false;
        await r`COMMIT`;
        r.release();
        await Z.end();
      },
    };
  }

  it('re-split first: the lesson request waits on the chapter lock, then is refused (chapter replaced)', async () => {
    const f = await family();
    const [c1] = await live(f.book);
    const P = actor(url, 'f2-split', { max: 2 });
    const L = actor(url, 'f2-lesson', { max: 2 });
    const Z = await holdAudit();
    try {
      const s = settle(split(P, f, [{ number: 1, title: 'All', firstPage: 3, lastPage: 20, origin: 'typed' }]));
      await untilWaiting(sql, 're-split held at its audit insert (chapters locked FOR UPDATE)', 'f2-split', {
        relation: 'audit_events',
      });
      const l = settle(ask(f, [c1!.id], L));
      await untilWaiting(
        sql,
        "lesson request waiting on the re-split's chapter lock",
        'f2-lesson',
        { row: true },
        {
          blockedBy: 'f2-split',
          settled: l,
        },
      );
      await Z.release();
      expect(await s).toEqual({ ok: true, value: { ok: true } });
      const lr = await l;
      expect(lr.ok && (lr.value as { ok: boolean }).ok).toBe(false);
      expect((await sql`SELECT count(*)::int AS n FROM lesson_chapters WHERE book_chapter_id = ${c1!.id}`)[0]!.n).toBe(
        0,
      );
    } finally {
      await Z.release();
      await P.end();
      await L.end();
    }
  });

  it('lesson request first: the re-split waits on the chapter, then refuses (chapter now in a lesson)', async () => {
    const f = await family();
    const [c1] = await live(f.book);
    const before = await fingerprint(f.book);
    const P = actor(url, 'f2-split', { max: 2 });
    const L = actor(url, 'f2-lesson', { max: 2 });
    const Z = await holdAudit();
    try {
      const l = settle(ask(f, [c1!.id], L));
      await untilWaiting(sql, 'lesson request held at its audit insert (chapter locked FOR SHARE)', 'f2-lesson', {
        relation: 'audit_events',
      });
      const s = settle(split(P, f, [{ number: 1, title: 'All', firstPage: 3, lastPage: 20, origin: 'typed' }]));
      await untilWaiting(
        sql,
        "re-split waiting on the lesson's chapter lock",
        'f2-split',
        { row: true },
        {
          blockedBy: 'f2-lesson',
          settled: s,
        },
      );
      await Z.release();
      const lr = await l;
      expect(lr.ok && (lr.value as { ok: boolean }).ok).toBe(true);
      expect(await s).toEqual({ ok: true, value: { ok: false, reason: 'in_use', use: 'lessons' } });
      expect(await fingerprint(f.book)).toBe(before);
    } finally {
      await Z.release();
      await P.end();
      await L.end();
    }
  });
});
