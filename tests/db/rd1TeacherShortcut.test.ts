import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  publish,
  saveDraft,
  startDraft,
  teacherAuthorableChapters,
  teacherDiagramsSummaryRow,
} from '@/server/conceptDiagrams';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { freshDatabase, type Pg } from './concurrency';
import { activeLink, createAdult, createChild } from './helpers';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';

/**
 * RD-1 Teacher dashboard shortcut (PO approval 15 Nov 2026): the "Concept diagrams" row of the
 * "This week" panel. The count is the number of chapters the signed-in teacher is authorised to
 * write for NOW; zero, or anything that removes the authorisation, hides the row. Synthetic
 * identities; throw-away database.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
// The sidebar's readiness check is cached for 30 s per process; each call here asks afresh.
let clock = Date.now();
const fresh = () => (clock += 60_000);
const row = (teacher: string) => teacherDiagramsSummaryRow(sql, teacher, fresh());
beforeAll(async () => {
  if (!RD1_DUAL_AUTHOR_SQL.length) return;
  db = await freshDatabase('rd1shortcut', RD1_DUAL_AUTHOR_SQL);
  sql = db.sql;
});
afterAll(async () => db?.drop());

const content: DiagramContent = {
  nodes: [
    {
      id: 'centre',
      parentId: null,
      position: 0,
      title: 'Sample',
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
};

async function book(
  owner: string,
  subject: string,
  kids: string[],
  chapters: Array<[number, boolean]>,
  published = true,
) {
  const [b] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${owner}, ${`Sample ${subject} book`}, ${subject}, 'chapter_files') RETURNING id`;
  const ids: string[] = [];
  for (const [n, complete] of chapters) {
    const [c] = await sql<{ id: string }[]>`INSERT INTO book_chapters (book_id, number, title, complete)
      VALUES (${b!.id}, ${n}, ${`Chapter ${n} (sample)`}, ${complete}) RETURNING id`;
    ids.push(c!.id);
  }
  for (const k of kids) await sql`INSERT INTO book_children (book_id, student_id) VALUES (${b!.id}, ${k})`;
  if (published) await sql`UPDATE books SET status = 'published' WHERE id = ${b!.id}`;
  return { id: b!.id, ch: ids };
}
async function teacherAccount(sa: string, subjects: string[]) {
  const t = await createAdult(sql, 'teacher');
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t}, 'self_registered', 'approved', ${subjects}, ${[5]}, ${sa}, now())`;
  return t;
}
/**
 * Teacher T, linked for science to child A. Counted: chapters 1 and 2 of the published science book.
 * Not counted, each for one reason: an unfinished chapter, an archived chapter, a maths book (subject
 * not on the link), an unpublished science book, an archived science book, a science book the child
 * was not given, and another family's science book (no link).
 */
async function world() {
  const sa = await createAdult(sql, 'superadmin');
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  for (const k of [a, b])
    await sql`UPDATE student_profiles SET subjects = ${['science', 'maths']} WHERE account_id = ${k}`;
  const t = await teacherAccount(sa, ['science', 'maths', 'english']);
  await activeLink(sql, { teacher: t, child: a, parent, subjects: ['science'] });
  const sci = await book(
    parent,
    'science',
    [a],
    [
      [1, true],
      [2, true],
      [3, false],
      [4, true],
    ],
  );
  await sql`UPDATE book_chapters SET archived_at = now() WHERE id = ${sci.ch[3]!}`;
  await book(parent, 'maths', [a], [[1, true]]);
  await book(parent, 'science', [a], [[1, true]], false);
  const archived = await book(parent, 'science', [a], [[1, true]]);
  await sql`UPDATE books SET archived_at = now() WHERE id = ${archived.id}`;
  await book(parent, 'science', [b], [[1, true]]); // given to the sibling the teacher is not linked to
  const other = await createAdult(sql, 'parent');
  const x = await createChild(sql, other);
  await book(other, 'science', [x], [[1, true]]);
  return { sa, parent, a, b, t, sci, other, x };
}
const TWO = { label: 'Concept diagrams', value: '2 chapters available', href: '/teacher/diagrams', arrow: true };

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('Teacher dashboard shortcut: the count', () => {
  it('counts exactly the chapters the teacher is authorised for: complete, live chapters of a published, live book in a linked subject, given to a linked student', async () => {
    const w = await world();
    expect(await row(w.t)).toEqual(TWO);
    const list = await teacherAuthorableChapters(sql, w.t);
    expect(list.map((c) => c.chapterId).sort()).toEqual([w.sci.ch[0]!, w.sci.ch[1]!].sort());
    // The row and the /teacher/diagrams page come from the same list, so they cannot disagree.
    expect((await row(w.t))!.value).toBe(`${list.length} chapters available`);
  });

  it('says "available", whatever the teacher has already written: a draft or a publication does not change the count', async () => {
    const w = await world();
    expect((await startDraft(sql, w.t, w.sci.ch[0]!)).ok).toBe(true);
    expect((await saveDraft(sql, w.t, w.sci.ch[0]!, content)).ok).toBe(true);
    expect(await row(w.t)).toEqual(TWO);
    expect((await publish(sql, w.t, w.sci.ch[0]!)).ok).toBe(true);
    expect(await row(w.t)).toEqual(TWO);
    expect(JSON.stringify(await row(w.t))).not.toMatch(/await|to write|missing|todo/i);
  });

  it('one chapter is singular; none hides the row', async () => {
    const w = await world();
    await sql`UPDATE book_chapters SET archived_at = now() WHERE id = ${w.sci.ch[1]!}`;
    expect(await row(w.t)).toEqual({ ...TWO, value: '1 chapter available' });
    await sql`UPDATE book_chapters SET archived_at = now() WHERE id = ${w.sci.ch[0]!}`;
    expect(await row(w.t)).toBeNull();
  });

  it('a second linked student for the same book does not count a chapter twice; a newly linked subject adds its chapters', async () => {
    const w = await world();
    await sql`INSERT INTO book_children (book_id, student_id) VALUES (${w.sci.id}, ${w.b})`;
    await activeLink(sql, { teacher: w.t, child: w.b, parent: w.parent, subjects: ['science'] });
    // Child b's own science book (1 chapter) is now in scope as well: 2 + 1, not 4.
    expect((await row(w.t))!.value).toBe('3 chapters available');
    await sql`UPDATE teacher_student_links SET subjects = ${['science', 'maths']} WHERE teacher_id = ${w.t} AND student_id = ${w.a}`;
    expect((await row(w.t))!.value).toBe('4 chapters available'); // the maths book given to a
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('Teacher dashboard shortcut: permissions', () => {
  const CASES: Array<[string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>]> = [
    [
      'the student link is no longer active',
      (w) => sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${w.t}`,
    ],
    [
      'the subject is taken off the link',
      async (w) => {
        await sql`UPDATE student_profiles SET subjects = ${['science', 'maths', 'english']} WHERE account_id = ${w.a}`;
        await sql`UPDATE teacher_student_links SET subjects = ${['english']} WHERE teacher_id = ${w.t}`;
      },
    ],
    ['the teacher account is deactivated', (w) => sql`UPDATE accounts SET status = 'deactivated' WHERE id = ${w.t}`],
    [
      'the teacher is no longer approved',
      (w) => sql`UPDATE teacher_profiles SET approval_status = 'rejected' WHERE account_id = ${w.t}`,
    ],
    ['the student account is deactivated', (w) => sql`UPDATE accounts SET status = 'deactivated' WHERE id = ${w.a}`],
    [
      'the book is taken away from the student',
      (w) => sql`DELETE FROM book_children WHERE book_id = ${w.sci.id} AND student_id = ${w.a}`,
    ],
    ['the book is unpublished', (w) => sql`UPDATE books SET status = 'draft' WHERE id = ${w.sci.id}`],
    ['the book is archived', (w) => sql`UPDATE books SET archived_at = now() WHERE id = ${w.sci.id}`],
  ];
  for (const [label, change] of CASES) {
    it(`no row once ${label}`, async () => {
      const w = await world();
      expect(await row(w.t)).toEqual(TWO);
      await change(w);
      expect(await row(w.t)).toBeNull();
      expect(await teacherAuthorableChapters(sql, w.t)).toEqual([]);
    });
  }

  it('only the teacher’s own scope: an unlinked teacher, a parent, a student, an admin and a malformed id get no row', async () => {
    const w = await world();
    const stranger = await teacherAccount(w.sa, ['science']);
    const admin = await createAdult(sql, 'admin');
    for (const who of [stranger, w.parent, w.other, w.a, admin, w.sa, 'not-a-uuid', "x' OR '1'='1"]) {
      expect(await row(who), who).toBeNull();
    }
    expect(await row(w.t)).toEqual(TWO); // the linked teacher is unaffected by the others
  });

  it('two teachers of the same student each get their own count; one teacher’s work does not change the other’s', async () => {
    const w = await world();
    const t2 = await teacherAccount(w.sa, ['maths']);
    await activeLink(sql, { teacher: t2, child: w.a, parent: w.parent, subjects: ['maths'] });
    expect((await row(t2))!.value).toBe('1 chapter available'); // the maths book only
    expect((await startDraft(sql, w.t, w.sci.ch[0]!)).ok).toBe(true);
    expect((await row(t2))!.value).toBe('1 chapter available');
    expect((await startDraft(sql, t2, w.sci.ch[0]!)).ok).toBe(false); // author isolation: not in t2's scope
  });
});

describe('Teacher dashboard shortcut without the RD-1 schema', () => {
  it('no row (the same condition that hides the sidebar item), and no error', async () => {
    const d = await freshDatabase('rd1shortcut0', []);
    try {
      const t = await createAdult(d.sql, 'teacher');
      expect(await teacherDiagramsSummaryRow(d.sql, t, fresh())).toBeNull();
    } finally {
      await d.drop();
    }
  });
});
