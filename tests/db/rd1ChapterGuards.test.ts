import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  archiveChapter,
  discardChapter,
  discardStaleChapters,
  getBookForViewer,
  setBookChapters,
} from '@/server/books';
import { discardDraft, publish, readChapter, saveDraft, startDraft } from '@/server/conceptDiagrams';
import { requestLesson, withdrawLesson } from '@/server/lessons';
import { requestMaterial, shareMaterial } from '@/server/materialRequests';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { singlePdfBook } from './bookFixtures';
import { actor, freshDatabase, settle, untilWaiting, type Pg } from './concurrency';
import { activeLink, createAdult, createChild, uniq } from './helpers';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';

/**
 * L-1 and L-2 (PO instructions of 14 Nov 2026), candidate v8. Synthetic data; throw-away database.
 *
 * L-1: an unfinished chapter that has a parent's concept diagram is never removed by the upload
 *      clean-up (automatic after two hours, or by hand). The diagram, its series and its version
 *      counter are preserved. Concurrent draft-versus-discard is serialised on the chapter row.
 * L-2: the single-chapter archive action refuses, changing nothing, when the chapter is in use, by
 *      the same rule as an F-2 re-split: any concept diagram or publication (parent or teacher,
 *      draft or released), any lesson reference (live or historical), a shared material, homework.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let url = '';
beforeAll(async () => {
  if (!FILES.length) return;
  db = await freshDatabase('rd1guard', FILES);
  sql = db.sql;
  url = db.url;
});
afterAll(async () => db?.drop());

const content = (title: string): DiagramContent => ({
  nodes: [
    {
      id: 'centre',
      parentId: null,
      position: 0,
      title,
      explanation: 'About.',
      example: null,
      source: null,
      linkLabel: null,
    },
    {
      id: 'n1',
      parentId: 'centre',
      position: 0,
      title: 'Idea',
      explanation: 'A sample.',
      example: null,
      source: null,
      linkLabel: null,
    },
  ],
  links: [],
  sourceNote: null,
});

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const START = new Date(Math.ceil(Date.now() / DAY) * DAY + 3 * DAY + 10 * 60 * MIN);

/** A parent, one child in science, an approved linked teacher, a published single-PDF book (2 chapters). */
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
  await sql`UPDATE books SET status = 'published' WHERE id = ${book}`;
  const chapters = await sql<{ id: string }[]>`
    SELECT id FROM book_chapters WHERE book_id = ${book} AND archived_at IS NULL ORDER BY number`;
  return { parent, child, t, book, c1: chapters[0]!.id, c2: chapters[1]!.id };
}
type F = Awaited<ReturnType<typeof family>>;

const rows = async (chapter: string) =>
  (
    await sql<{ s: string }[]>`
      SELECT concat_ws('|',
        (SELECT string_agg(concat_ws(',', author_id, version, status), ';' ORDER BY author_id, version) FROM chapter_concept_diagrams WHERE chapter_id = ${chapter}),
        (SELECT string_agg(concat_ws(',', author_id, last_version, latest_released), ';' ORDER BY author_id) FROM concept_diagram_series WHERE chapter_id = ${chapter}),
        (SELECT string_agg(concat_ws(',', author_id, student_id, version, superseded_at IS NULL), ';' ORDER BY author_id, student_id, version) FROM concept_diagram_publications WHERE chapter_id = ${chapter}),
        (SELECT concat_ws(',', archived_at IS NULL, complete, number, title) FROM book_chapters WHERE id = ${chapter})) AS s`
  )[0]!.s;
const archived = async (chapter: string) =>
  (await sql`SELECT archived_at FROM book_chapters WHERE id = ${chapter}`)[0]!.archived_at !== null;
const unfinished = async (book: string, n: number, age = '3 hours') =>
  (
    await sql<{ id: string }[]>`
      INSERT INTO book_chapters (book_id, number, title, complete, created_at)
      VALUES (${book}, ${n}, ${`Unfinished ${n} (sample)`}, false, now() - ${age}::interval) RETURNING id`
  )[0]!.id;
const chapterBook = async (parent: string) =>
  (
    await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
      VALUES (${parent}, 'Chapter book (sample)', 'science', 'chapter_files') RETURNING id`
  )[0]!.id;

describe.skipIf(FILES.length === 0)('L-1: an unfinished chapter with a concept diagram is never cleaned up', () => {
  it('automatic clean-up (older than two hours) skips it; chapters without a diagram are still removed', async () => {
    const f = await family();
    const book = await chapterBook(f.parent);
    const kept = await unfinished(book, 1);
    const gone = await unfinished(book, 2);
    const fresh = await unfinished(book, 3, '10 minutes');
    expect(await startDraft(sql, f.parent, kept)).toEqual({ ok: true, value: { version: 1 } });
    await saveDraft(sql, f.parent, kept, content('Draft on an unfinished chapter'));
    const before = await rows(kept);
    expect(await discardStaleChapters(sql, f.parent)).toBe(1);
    expect((await sql`SELECT id FROM book_chapters WHERE book_id = ${book} ORDER BY number`).map((r) => r.id)).toEqual([
      kept,
      fresh,
    ]);
    expect(await rows(kept)).toBe(before);
    // Running it again changes nothing either (idempotent).
    expect(await discardStaleChapters(sql, f.parent)).toBe(0);
    expect(await rows(kept)).toBe(before);
    void gone;
  });

  it('manual discard is refused while a diagram exists; allowed after the parent discards the diagram; the counter was kept until then', async () => {
    const f = await family();
    const book = await chapterBook(f.parent);
    const ch = await unfinished(book, 1, '5 minutes');
    await startDraft(sql, f.parent, ch);
    const before = await rows(ch);
    expect(await discardChapter(sql, f.parent, ch)).toEqual({ ok: false, reason: 'has_diagram' });
    expect(await rows(ch)).toBe(before);
    // Discard the draft, start another: version 2 (D2: the number 1 is never reused).
    expect((await discardDraft(sql, f.parent, ch)).ok).toBe(true);
    expect(await startDraft(sql, f.parent, ch)).toEqual({ ok: true, value: { version: 2 } });
    expect(await discardChapter(sql, f.parent, ch)).toEqual({ ok: false, reason: 'has_diagram' });
    expect((await discardDraft(sql, f.parent, ch)).ok).toBe(true);
    expect(await discardChapter(sql, f.parent, ch)).toEqual({ ok: true });
    expect((await sql`SELECT 1 FROM book_chapters WHERE id = ${ch}`).length).toBe(0);
  });

  it('another parent cannot discard it, and a chapter that is already complete is never touched', async () => {
    const f = await family();
    const other = await createAdult(sql, 'parent');
    const book = await chapterBook(f.parent);
    const ch = await unfinished(book, 1);
    expect(await discardChapter(sql, other, ch)).toEqual({ ok: false, reason: 'not_found' });
    expect(await discardChapter(sql, f.parent, f.c1)).toEqual({ ok: false, reason: 'not_found' });
    expect(await discardStaleChapters(sql, other)).toBe(0);
    expect((await sql`SELECT 1 FROM book_chapters WHERE id = ${ch}`).length).toBe(1);
  });

  it('[concurrency] a draft being started when the discard arrives: the discard waits, then refuses; the draft survives', async () => {
    const f = await family();
    const book = await chapterBook(f.parent);
    const ch = await unfinished(book, 1);
    const A = actor(url, 'l1-draft');
    const B = actor(url, 'l1-discard', { max: 2 });
    const hold = await A.reserve();
    try {
      await hold`BEGIN`;
      await hold`SELECT concept_diagram_new_draft(${ch}, ${f.parent})`; // uncommitted; holds the chapter row (shared)
      const d = settle(discardChapter(B, f.parent, ch));
      await untilWaiting(
        sql,
        "the discard waits for the draft's lock on the chapter row",
        'l1-discard',
        { row: true },
        {
          blockedBy: 'l1-draft',
          settled: d,
        },
      );
      await hold`COMMIT`;
      expect(await d).toEqual({ ok: true, value: { ok: false, reason: 'has_diagram' } });
      expect(
        (await sql`SELECT status FROM chapter_concept_diagrams WHERE chapter_id = ${ch}`).map((r) => r.status),
      ).toEqual(['draft']);
    } finally {
      await hold`ROLLBACK`.catch(() => {});
      hold.release();
      await A.end();
      await B.end();
    }
  });

  it('[concurrency] same race through the automatic clean-up: the chapter and the draft survive', async () => {
    const f = await family();
    const book = await chapterBook(f.parent);
    const ch = await unfinished(book, 1);
    const A = actor(url, 'l1-draft');
    const B = actor(url, 'l1-stale', { max: 2 });
    const hold = await A.reserve();
    try {
      await hold`BEGIN`;
      await hold`SELECT concept_diagram_new_draft(${ch}, ${f.parent})`;
      const d = settle(discardStaleChapters(B, f.parent));
      await untilWaiting(
        sql,
        "the clean-up waits for the draft's lock on the chapter row",
        'l1-stale',
        { row: true },
        {
          blockedBy: 'l1-draft',
          settled: d,
        },
      );
      await hold`COMMIT`;
      expect(await d).toEqual({ ok: true, value: 0 });
      expect((await sql`SELECT 1 FROM book_chapters WHERE id = ${ch}`).length).toBe(1);
      expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${ch}`).length).toBe(1);
    } finally {
      await hold`ROLLBACK`.catch(() => {});
      hold.release();
      await A.end();
      await B.end();
    }
  });

  it('[concurrency] the discard got there first: the draft waits on the chapter row, then is refused; nothing is left behind', async () => {
    const f = await family();
    const book = await chapterBook(f.parent);
    const ch = await unfinished(book, 1);
    const A = actor(url, 'l1-discard-first');
    const B = actor(url, 'l1-draft-second', { max: 2 });
    const hold = await A.reserve();
    try {
      // The same statements, in the same order, as dropChapter(): lock, check, delete; left uncommitted.
      await hold`BEGIN`;
      await hold`SELECT 1 FROM book_chapters WHERE id = ${ch} AND NOT complete FOR UPDATE`;
      expect((await hold`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${ch}`).length).toBe(0);
      await hold`DELETE FROM book_chapters WHERE id = ${ch} AND NOT complete`;
      const d = settle(startDraft(B, f.parent, ch));
      await untilWaiting(
        sql,
        "the draft waits for the discard's lock on the chapter row",
        'l1-draft-second',
        { row: true },
        {
          blockedBy: 'l1-discard-first',
          settled: d,
        },
      );
      await hold`COMMIT`;
      const r = await d;
      expect(r.ok && (r.value as { ok: boolean }).ok).toBe(false);
      expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${ch}`).length).toBe(0);
      expect((await sql`SELECT 1 FROM concept_diagram_series WHERE chapter_id = ${ch}`).length).toBe(0);
    } finally {
      await hold`ROLLBACK`.catch(() => {});
      hold.release();
      await A.end();
      await B.end();
    }
  });
});

describe.skipIf(FILES.length === 0)('L-2: the single-chapter archive refuses a chapter that is in use', () => {
  const refused = async (f: F, chapter: string, use: string) => {
    const before = await rows(chapter);
    expect(await archiveChapter(sql, f.parent, chapter)).toEqual({ ok: false, reason: 'in_use', use });
    expect(await rows(chapter)).toBe(before);
    expect(await archived(chapter)).toBe(false);
  };

  it("a parent's own DRAFT diagram", async () => {
    const f = await family();
    await startDraft(sql, f.parent, f.c1);
    await refused(f, f.c1, 'diagrams');
  });

  it("a parent's PUBLISHED diagram (and its history after a second version)", async () => {
    const f = await family();
    for (const t of ['v1', 'v2']) {
      await startDraft(sql, f.parent, f.c1);
      await saveDraft(sql, f.parent, f.c1, content(t));
      expect((await publish(sql, f.parent, f.c1)).ok).toBe(true);
    }
    await refused(f, f.c1, 'diagrams');
  });

  it("a teacher's unpublished DRAFT (the parent cannot see it, and is told only that a diagram exists)", async () => {
    const f = await family();
    await startDraft(sql, f.t, f.c1);
    await saveDraft(sql, f.t, f.c1, content('Teacher draft'));
    await refused(f, f.c1, 'diagrams');
  });

  it("a teacher's PUBLICATION: refused, and the student still reads it", async () => {
    const f = await family();
    await startDraft(sql, f.t, f.c1);
    await saveDraft(sql, f.t, f.c1, content('Teacher v1'));
    expect(await publish(sql, f.t, f.c1)).toMatchObject({ ok: true, value: { recipients: 1 } });
    const seen = async () => {
      const book = await getBookForViewer(sql, f.child, f.book);
      return (await readChapter(sql, { id: f.child, role: 'student' }, book!, f.c1))!.teachers.map((t) => t.version);
    };
    expect(await seen()).toEqual([1]);
    await refused(f, f.c1, 'diagrams');
    expect(await seen()).toEqual([1]);
  });

  it('publication history only (the teacher was unlinked afterwards): still refused', async () => {
    const f = await family();
    await startDraft(sql, f.t, f.c1);
    await saveDraft(sql, f.t, f.c1, content('Teacher v1'));
    await publish(sql, f.t, f.c1);
    await sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${f.t}`;
    await refused(f, f.c1, 'diagrams');
  });

  it('a LIVE lesson reference, and the same lesson once it is HISTORICAL (withdrawn)', async () => {
    const f = await family();
    const r = await requestLesson(sql, f.parent, {
      childId: f.child,
      teacherId: f.t,
      subject: 'science',
      priceMinor: String(Math.floor((60000 * 30 * 2 + 60) / 120)),
      currency: 'INR',
      basis: 'listed',
      startsAt: START.toISOString(),
      minutes: '30',
      chapterIds: [f.c1],
    });
    expect(r.ok).toBe(true);
    await refused(f, f.c1, 'lessons');
    const [l] = await sql<
      { id: string }[]
    >`SELECT lesson_id AS id FROM lesson_chapters WHERE book_chapter_id = ${f.c1}`;
    expect((await withdrawLesson(sql, f.parent, l!.id)).ok).toBe(true);
    expect((await sql`SELECT status FROM lessons WHERE id = ${l!.id}`)[0]!.status).not.toMatch(
      /requested|proposed|confirmed/,
    );
    await refused(f, f.c1, 'lessons'); // historical: the lesson's record still names the chapter
  });

  it('homework: a worksheet that names the chapter as its source', async () => {
    const f = await family();
    await sql`INSERT INTO worksheets (teacher_id, kind, title, grade, board, subject, source_chapter_id)
              VALUES (${f.t}, 'exercise', 'Sample worksheet', 5, 'CBSE', 'science', ${f.c2})`;
    await refused(f, f.c2, 'homework');
  });

  it("shared for a lesson (material request): the chapter a parent shared in answer to a teacher's request; also once the request is closed", async () => {
    const f = await family();
    // A lesson on chapter 1; the teacher asks for extra material; the parent answers with chapter 2.
    const r = await requestLesson(sql, f.parent, {
      childId: f.child,
      teacherId: f.t,
      subject: 'science',
      priceMinor: String(Math.floor((60000 * 30 * 2 + 60) / 120)),
      currency: 'INR',
      basis: 'listed',
      startsAt: START.toISOString(),
      minutes: '30',
      chapterIds: [f.c1],
    });
    expect(r.ok).toBe(true);
    const [l] = await sql<
      { id: string }[]
    >`SELECT lesson_id AS id FROM lesson_chapters WHERE book_chapter_id = ${f.c1}`;
    expect(
      await requestMaterial(sql, f.t, { lessonId: l!.id, description: 'The exercises on water (sample)' }),
    ).toMatchObject({
      ok: true,
    });
    const [m] = await sql<{ id: string }[]>`SELECT id FROM material_requests WHERE lesson_id = ${l!.id}`;
    // Before it is shared, chapter 2 is used by nothing: this is the reference under test, and only it.
    expect((await sql`SELECT 1 FROM lesson_chapters WHERE book_chapter_id = ${f.c2}`).length).toBe(0);
    expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${f.c2}`).length).toBe(0);
    expect(await shareMaterial(sql, f.parent, { requestId: m!.id, bookId: f.book, chapterId: f.c2 })).toMatchObject({
      ok: true,
    });
    expect((await sql`SELECT shared_chapter_id FROM material_requests WHERE id = ${m!.id}`)[0]!.shared_chapter_id).toBe(
      f.c2,
    );
    await refused(f, f.c2, 'shares');
    // The same protection on the F-2 path: re-splitting may not replace the shared chapter either.
    const before = await rows(f.c2);
    expect(
      await setBookChapters(sql, f.parent, f.book, {
        chapters: [
          { number: 1, title: 'Plants around us', firstPage: 3, lastPage: 10, origin: 'typed' },
          { number: 2, title: 'Water, re-cut', firstPage: 11, lastPage: 14, origin: 'typed' },
          { number: 3, title: 'Air', firstPage: 15, lastPage: 20, origin: 'typed' },
        ],
        method: 'manual',
        pageOffset: null,
      }),
    ).toEqual({ ok: false, reason: 'in_use', use: 'shares' });
    expect(await rows(f.c2)).toBe(before);
    // Historical: the lesson is withdrawn, which closes the request; the record still names the chapter.
    expect((await withdrawLesson(sql, f.parent, l!.id)).ok).toBe(true);
    expect((await sql`SELECT shared_chapter_id FROM material_requests WHERE id = ${m!.id}`)[0]!.shared_chapter_id).toBe(
      f.c2,
    );
    await refused(f, f.c2, 'shares');
  });

  it('a chapter nothing uses is archived as before; its neighbour in use is unaffected', async () => {
    const f = await family();
    await startDraft(sql, f.parent, f.c1);
    expect(await archiveChapter(sql, f.parent, f.c2)).toEqual({ ok: true });
    expect(await archived(f.c2)).toBe(true);
    expect(await archived(f.c1)).toBe(false);
  });

  it('after the parent discards their own draft (the only use), the chapter can be archived', async () => {
    const f = await family();
    await startDraft(sql, f.parent, f.c1);
    await refused(f, f.c1, 'diagrams');
    expect((await discardDraft(sql, f.parent, f.c1)).ok).toBe(true);
    expect(await archiveChapter(sql, f.parent, f.c1)).toEqual({ ok: true });
  });

  it('[concurrency] a teacher draft being started when the archive arrives: the archive waits, then refuses', async () => {
    const f = await family();
    const A = actor(url, 'l2-draft');
    const B = actor(url, 'l2-archive', { max: 2 });
    const hold = await A.reserve();
    try {
      await hold`BEGIN`;
      await hold`SELECT concept_diagram_new_draft(${f.c1}, ${f.t})`;
      const d = settle(archiveChapter(B, f.parent, f.c1));
      await untilWaiting(
        sql,
        "the archive waits for the draft's lock on the chapter row",
        'l2-archive',
        { row: true },
        {
          blockedBy: 'l2-draft',
          settled: d,
        },
      );
      await hold`COMMIT`;
      expect(await d).toEqual({ ok: true, value: { ok: false, reason: 'in_use', use: 'diagrams' } });
      expect(await archived(f.c1)).toBe(false);
    } finally {
      await hold`ROLLBACK`.catch(() => {});
      hold.release();
      await A.end();
      await B.end();
    }
  });
});
