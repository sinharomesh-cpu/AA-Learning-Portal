import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getBookForViewer } from '@/server/books';
import {
  getAuthorView,
  parentOwnDiagramOverview,
  parentTeacherPublications,
  publish,
  readChapter,
  saveDraft,
  startDraft,
} from '@/server/conceptDiagrams';
import { restoreDiagram, takeDownDiagram } from '@/server/conceptDiagramOversight';
import { removeTeacher } from '@/server/teacherLinks';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { freshDatabase, type Pg } from './concurrency';
import { activeLink, createAdult, createChild } from './helpers';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';

/**
 * RD-1 Parent overview (/parent/diagrams), PO approval of 15 Nov 2026: the two list functions and
 * the shared reader for a second guardian. Everything a parent is shown is chosen by the server;
 * these tests prove the choice. Synthetic identities; throw-away database.
 *
 * The world: guardians P1 and P2 share child A; P1 alone has child B. P1 owns the science book
 * (given to A and B). P2 owns a maths book (given to A). A separate family (P3, child X) has its
 * own book. Teacher T teaches A, B and X; teacher T2 teaches A.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  if (!RD1_DUAL_AUTHOR_SQL.length) return;
  db = await freshDatabase('rd1parent', RD1_DUAL_AUTHOR_SQL);
  sql = db.sql;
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
const REASON = 'Sample reason: needs a correction before children read it.';

async function teacher(name: string, sa: string, subjects: string[]) {
  const t = await createAdult(sql, 'teacher');
  await sql`UPDATE accounts SET display_name = ${name} WHERE id = ${t}`;
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t}, 'self_registered', 'approved', ${subjects}, ${[5]}, ${sa}, now())`;
  return t;
}
async function book(
  owner: string,
  title: string,
  subject: string,
  kids: string[],
  chapters: Array<[number, string, boolean]>,
) {
  const [b] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${owner}, ${title}, ${subject}, 'chapter_files') RETURNING id`;
  const ids: string[] = [];
  for (const [n, t, complete] of chapters) {
    const [c] = await sql<{ id: string }[]>`
      INSERT INTO book_chapters (book_id, number, title, complete) VALUES (${b!.id}, ${n}, ${t}, ${complete}) RETURNING id`;
    ids.push(c!.id);
  }
  for (const k of kids) await sql`INSERT INTO book_children (book_id, student_id) VALUES (${b!.id}, ${k})`;
  await sql`UPDATE books SET status = 'published' WHERE id = ${b!.id}`;
  return { id: b!.id, ch: ids };
}
const write = async (author: string, chapter: string, title: string, andPublish: boolean) => {
  expect((await startDraft(sql, author, chapter)).ok, `start ${title}`).toBe(true);
  expect((await saveDraft(sql, author, chapter, content(title))).ok, `save ${title}`).toBe(true);
  if (andPublish) expect((await publish(sql, author, chapter)).ok, `publish ${title}`).toBe(true);
};

async function world() {
  const sa = await createAdult(sql, 'superadmin');
  const p1 = await createAdult(sql, 'parent');
  const p2 = await createAdult(sql, 'parent');
  const p3 = await createAdult(sql, 'parent');
  const a = await createChild(sql, p1);
  const b = await createChild(sql, p1);
  const x = await createChild(sql, p3);
  await sql`INSERT INTO guardian_links (parent_id, student_id) VALUES (${p2}, ${a})`; // P2: second guardian of A only
  await sql`UPDATE accounts SET display_name = 'Child A (sample)' WHERE id = ${a}`;
  await sql`UPDATE accounts SET display_name = 'Child B (sample)' WHERE id = ${b}`;
  await sql`UPDATE accounts SET display_name = 'Child X (sample)' WHERE id = ${x}`;
  for (const k of [a, b, x])
    await sql`UPDATE student_profiles SET subjects = ${['science', 'maths']} WHERE account_id = ${k}`;
  const t = await teacher('Teacher One (sample)', sa, ['science']);
  const t2 = await teacher('Teacher Two (sample)', sa, ['science']);
  await activeLink(sql, { teacher: t, child: a, parent: p1, subjects: ['science'] });
  await activeLink(sql, { teacher: t, child: b, parent: p1, subjects: ['science'] });
  await activeLink(sql, { teacher: t, child: x, parent: p3, subjects: ['science'] });
  await activeLink(sql, { teacher: t2, child: a, parent: p1, subjects: ['science'] });
  // P1's science book: three live chapters (the third unfinished) and one archived chapter.
  const sci = await book(
    p1,
    'P1 SCIENCE BOOK (sample)',
    'science',
    [a, b],
    [
      [1, 'Plants', true],
      [2, 'Water', true],
      [3, 'Air (upload not finished)', false],
      [4, 'Old chapter', true],
    ],
  );
  await sql`UPDATE book_chapters SET archived_at = now() WHERE id = ${sci.ch[3]!}`;
  const gone = await book(p1, 'P1 ARCHIVED BOOK (sample)', 'science', [a], [[1, 'Gone', true]]);
  await sql`UPDATE books SET archived_at = now() WHERE id = ${gone.id}`;
  const maths = await book(p2, 'P2 MATHS BOOK (sample)', 'maths', [a], [[1, 'Numbers', true]]);
  const other = await book(p3, 'P3 OTHER FAMILY BOOK (sample)', 'science', [x], [[1, 'Rocks', true]]);
  // P1: chapter 1 published v1 with a v2 draft; chapter 2 a first draft; chapter 3 (unfinished) a draft.
  await write(p1, sci.ch[0]!, 'P1 PUBLISHED V1', true);
  await write(p1, sci.ch[0]!, 'P1 DRAFT V2', false);
  await write(p1, sci.ch[1]!, 'P1 DRAFT ONLY', false);
  await write(p1, sci.ch[2]!, 'P1 DRAFT ON UNFINISHED CHAPTER', false);
  await write(p2, maths.ch[0]!, 'P2 DRAFT ONLY', false);
  await write(p3, other.ch[0]!, 'P3 PUBLISHED', true);
  // Teachers: T publishes chapter 1 (to A and B); T2 publishes chapter 2 (to A) and keeps a draft on chapter 1.
  await write(t, sci.ch[0]!, 'T PUBLISHED CH1', true);
  await write(t2, sci.ch[1]!, 'T2 PUBLISHED CH2', true);
  await write(t2, sci.ch[0]!, 'T2 DRAFT ONLY CH1', false);
  await write(t, other.ch[0]!, 'T PUBLISHED OTHER FAMILY', true);
  return { sa, p1, p2, p3, a, b, x, t, t2, sci, maths, other, gone };
}
type W = Awaited<ReturnType<typeof world>>;
const pubs = async (parent: string) =>
  ((await parentTeacherPublications(sql, parent)) ?? []).map(
    (r) =>
      `${r.childName}|${r.bookTitle}|${r.chapterNumber}|${r.teacherName}|v${r.version}|${r.ownBook ? 'own' : 'other'}`,
  );
const A1 = 'Child A (sample)|P1 SCIENCE BOOK (sample)|1|Teacher One (sample)|v1';
const A2 = 'Child A (sample)|P1 SCIENCE BOOK (sample)|2|Teacher Two (sample)|v1';
const B1 = 'Child B (sample)|P1 SCIENCE BOOK (sample)|1|Teacher One (sample)|v1';
const diagramOf = async (author: string, chapter: string, version: number) =>
  (
    await sql<{ id: string }[]>`SELECT id FROM chapter_concept_diagrams
      WHERE author_id = ${author} AND chapter_id = ${chapter} AND version = ${version}`
  )[0]!.id;

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('Parent overview, section A: my concept diagrams', () => {
  let w: W;
  beforeAll(async () => {
    w = await world();
  });

  it('lists every live chapter of the parent’s own unarchived books with the state of their OWN series, and nothing else', async () => {
    const rows = (await parentOwnDiagramOverview(sql, w.p1))!;
    expect(
      rows.map((r) => [
        r.bookTitle,
        r.chapterNumber,
        r.chapterComplete,
        r.draft?.version ?? null,
        r.published?.version ?? null,
      ]),
    ).toEqual([
      ['P1 SCIENCE BOOK (sample)', 1, true, 2, 1], // published v1 and a v2 draft: both shown
      ['P1 SCIENCE BOOK (sample)', 2, true, 1, null], // draft
      ['P1 SCIENCE BOOK (sample)', 3, false, 1, null], // draft on an unfinished chapter: still listed (PO decision 2)
    ]);
    expect(rows.every((r) => r.bookId === w.sci.id && r.subject === 'science')).toBe(true);
    const text = JSON.stringify(rows);
    for (const never of ['ARCHIVED', 'Old chapter', 'P2 MATHS', 'P3 OTHER', 'Teacher', 'DRAFT', 'PUBLISHED V1']) {
      expect(text, never).not.toContain(never); // no archived book or chapter, no other parent, no teacher, no diagram content
    }
    // Exactly these fields: no diagram id, no author id, no content.
    expect(Object.keys(rows[0]!).sort()).toEqual(
      [
        'bookId',
        'bookTitle',
        'chapterComplete',
        'chapterId',
        'chapterNumber',
        'chapterTitle',
        'draft',
        'published',
        'subject',
      ].sort(),
    );
  });

  it('dates are the stored ones: when the draft was started and when the version was published; no last-saved value exists', async () => {
    const [r] = (await parentOwnDiagramOverview(sql, w.p1))!;
    const [d] = await sql<{ created_at: Date }[]>`SELECT created_at FROM chapter_concept_diagrams
      WHERE chapter_id = ${w.sci.ch[0]!} AND author_id = ${w.p1} AND status = 'draft'`;
    const [p] = await sql<{ published_at: Date }[]>`SELECT published_at FROM chapter_concept_diagrams
      WHERE chapter_id = ${w.sci.ch[0]!} AND author_id = ${w.p1} AND status = 'published'`;
    expect(r!.draft!.startedAt.getTime()).toBe(d!.created_at.getTime());
    expect(r!.published!.publishedAt.getTime()).toBe(p!.published_at.getTime());
    expect(Object.keys(r!.draft!).sort()).toEqual(['startedAt', 'version']);
    expect(Object.keys(r!.published!).sort()).toEqual(['publishedAt', 'takenDown', 'version']);
    // Saving the draft again does not move "Draft started" (it is not a last-saved time).
    await new Promise((res) => setTimeout(res, 20));
    await saveDraft(sql, w.p1, w.sci.ch[0]!, content('P1 DRAFT V2 again'));
    expect((await parentOwnDiagramOverview(sql, w.p1))![0]!.draft!.startedAt.getTime()).toBe(d!.created_at.getTime());
  });

  it('each parent sees only their own books: the second guardian does not get the owner’s chapters or drafts, and the reverse', async () => {
    const p2 = (await parentOwnDiagramOverview(sql, w.p2))!;
    expect(p2.map((r) => [r.bookTitle, r.draft?.version ?? null, r.published])).toEqual([
      ['P2 MATHS BOOK (sample)', 1, null],
    ]);
    expect(JSON.stringify(await parentOwnDiagramOverview(sql, w.p1))).not.toContain('MATHS');
    const p3 = (await parentOwnDiagramOverview(sql, w.p3))!;
    expect(p3.map((r) => [r.bookTitle, r.published?.version])).toEqual([['P3 OTHER FAMILY BOOK (sample)', 1]]);
  });

  it('the own series only: a teacher’s draft or publication on the same chapter never changes the parent’s row', async () => {
    const before = JSON.stringify(await parentOwnDiagramOverview(sql, w.p1));
    // Chapter 2 has a teacher publication and no parent publication: the parent's row says draft, not published.
    expect((await parentOwnDiagramOverview(sql, w.p1))![1]!.published).toBeNull();
    await write(w.t, w.sci.ch[1]!, 'T ANOTHER', true);
    expect(JSON.stringify(await parentOwnDiagramOverview(sql, w.p1))).toBe(before);
  });

  it('a published version under takedown is marked; an unfinished chapter keeps its draft and still cannot be published', async () => {
    const id = await diagramOf(w.p1, w.sci.ch[0]!, 1);
    expect(await takeDownDiagram(sql, w.sa, id, REASON)).toEqual({ ok: true });
    expect((await parentOwnDiagramOverview(sql, w.p1))![0]!.published).toMatchObject({ version: 1, takenDown: true });
    expect(await restoreDiagram(sql, w.sa, id, REASON)).toEqual({ ok: true });
    expect((await parentOwnDiagramOverview(sql, w.p1))![0]!.published).toMatchObject({ version: 1, takenDown: false });
    expect(await publish(sql, w.p1, w.sci.ch[2]!)).toMatchObject({ ok: false, error: 'publish_refused' });
    expect((await parentOwnDiagramOverview(sql, w.p1))![2]).toMatchObject({
      chapterComplete: false,
      draft: { version: 1 },
      published: null,
    });
  });

  it('only an active parent gets a list: a teacher, a student, an admin, a turned-off parent and a malformed id get nothing', async () => {
    const admin = await createAdult(sql, 'admin');
    const off = await createAdult(sql, 'parent', 'deactivated');
    for (const who of [w.t, w.a, admin, w.sa, off, 'not-a-uuid', "x' OR '1'='1"]) {
      expect(await parentOwnDiagramOverview(sql, who), who).toBeNull();
      expect(await parentTeacherPublications(sql, who), who).toBeNull();
    }
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('Parent overview, section B: from the children’s teachers', () => {
  let w: W;
  beforeAll(async () => {
    w = await world();
  });

  it('the owner sees the current teacher publications for each of their children; never a teacher draft, never another family', async () => {
    expect(await pubs(w.p1)).toEqual([`${A1}|own`, `${A2}|own`, `${B1}|own`]);
    const rows = (await parentTeacherPublications(sql, w.p1))!;
    // T2's unpublished draft on chapter 1 produced no row; the other family's publication is absent.
    expect(rows.filter((r) => r.chapterNumber === 1).map((r) => r.teacherName)).toEqual([
      'Teacher One (sample)',
      'Teacher One (sample)',
    ]);
    expect(JSON.stringify(rows)).not.toContain('OTHER FAMILY');
    expect(JSON.stringify(rows)).not.toContain('Child X');
    // A list: no diagram content and no diagram, publication or teacher ids.
    expect(Object.keys(rows[0]!).sort()).toEqual(
      [
        'bookId',
        'bookTitle',
        'chapterId',
        'chapterNumber',
        'chapterTitle',
        'childKey',
        'childName',
        'ownBook',
        'publishedAt',
        'subject',
        'teacherName',
        'version',
      ].sort(),
    );
    const ids = (
      await sql<
        { id: string }[]
      >`SELECT id FROM chapter_concept_diagrams UNION SELECT id FROM concept_diagram_publications`
    ).map((r) => r.id);
    const text = JSON.stringify(rows);
    for (const id of [...ids, w.t, w.t2]) expect(text).not.toContain(id);
  });

  it('SECOND GUARDIAN: sees the publications for the child they are a guardian of, on the other guardian’s book; nothing for the other child', async () => {
    expect(await pubs(w.p2)).toEqual([`${A1}|other`, `${A2}|other`]);
    expect(JSON.stringify(await parentTeacherPublications(sql, w.p2))).not.toContain('Child B');
  });

  it('SECOND GUARDIAN, shared reader: may open the book; reads only the teachers’ current publications for their own child; never the owner’s diagram or any draft', async () => {
    const bk = (await getBookForViewer(sql, w.p2, w.sci.id))!;
    expect(bk).not.toBeNull();
    expect(bk.isOwner).toBe(false);
    const r1 = (await readChapter(sql, { id: w.p2, role: 'parent' }, bk, w.sci.ch[0]!))!;
    expect(r1.parent).toBeNull(); // P1 HAS a published diagram here; it is not shown to the other guardian
    expect(r1.teachers).toEqual([]);
    expect(r1.perChild.map((c) => [c.childName, c.teachers.map((t) => `${t.authorName} v${t.version}`)])).toEqual([
      ['Child A (sample)', ['Teacher One (sample) v1']],
    ]);
    const seen = JSON.stringify([r1, await readChapter(sql, { id: w.p2, role: 'parent' }, bk, w.sci.ch[1]!)]);
    expect(seen).toContain('T PUBLISHED CH1');
    expect(seen).toContain('T2 PUBLISHED CH2');
    for (const never of ['P1 PUBLISHED V1', 'P1 DRAFT', 'T2 DRAFT ONLY', 'Child B', w.b])
      expect(seen, never).not.toContain(never);
    // Authoring stays owner-only: the second guardian has no author view and cannot start, save or publish.
    expect(await getAuthorView(sql, w.p2, w.sci.ch[0]!)).toMatchObject({ ok: false, error: 'not_found' });
    expect((await startDraft(sql, w.p2, w.sci.ch[0]!)).ok).toBe(false);
    expect((await saveDraft(sql, w.p2, w.sci.ch[0]!, content('intrusion'))).ok).toBe(false);
    expect((await publish(sql, w.p2, w.sci.ch[0]!)).ok).toBe(false);
    expect(await parentOwnDiagramOverview(sql, w.p2)).toHaveLength(1); // still only their own maths book
    // An unfinished or archived chapter of that book is not readable by them.
    expect(await readChapter(sql, { id: w.p2, role: 'parent' }, bk, w.sci.ch[2]!)).toBeNull();
    expect(await readChapter(sql, { id: w.p2, role: 'parent' }, bk, w.sci.ch[3]!)).toBeNull();
  });

  it('unchanged for everyone else: the owner still reads their own published diagram; the student and the teacher still read it too', async () => {
    const owner = (await getBookForViewer(sql, w.p1, w.sci.id))!;
    const r = (await readChapter(sql, { id: w.p1, role: 'parent' }, owner, w.sci.ch[0]!))!;
    expect(r.parent?.version).toBe(1);
    expect(r.perChild.map((c) => c.childName)).toEqual(['Child A (sample)', 'Child B (sample)']);
    const kid = (await getBookForViewer(sql, w.a, w.sci.id))!;
    const s = (await readChapter(sql, { id: w.a, role: 'student' }, kid, w.sci.ch[0]!))!;
    expect(s.parent?.version).toBe(1);
    expect(s.teachers.map((t) => t.authorName)).toEqual(['Teacher One (sample)']);
    const tb = (await getBookForViewer(sql, w.t, w.sci.id))!;
    expect((await readChapter(sql, { id: w.t, role: 'teacher' }, tb, w.sci.ch[0]!))!.parent?.version).toBe(1);
  });

  it('another family: no list entry, no book, no chapter, whatever ids are sent', async () => {
    expect(await pubs(w.p3)).toEqual(['Child X (sample)|P3 OTHER FAMILY BOOK (sample)|1|Teacher One (sample)|v1|own']);
    expect(await getBookForViewer(sql, w.p3, w.sci.id)).toBeNull();
    expect(await getAuthorView(sql, w.p3, w.sci.ch[0]!)).toMatchObject({ ok: false, error: 'not_found' });
    // Even handed a book object they should never have had, the reader gives them no child's publications.
    const owner = (await getBookForViewer(sql, w.p1, w.sci.id))!;
    const forced = await readChapter(sql, { id: w.p3, role: 'parent' }, { ...owner, isOwner: false }, w.sci.ch[0]!);
    expect(forced?.parent ?? null).toBeNull();
    expect(forced?.perChild ?? []).toEqual([]);
    expect(await getBookForViewer(sql, w.p1, w.other.id)).toBeNull();
    expect(await getBookForViewer(sql, w.p2, w.other.id)).toBeNull();
  });

  it('the list and the reader agree: every listed entry is readable on the shared reader, and the reader shows nothing the list lacks', async () => {
    for (const parent of [w.p1, w.p2, w.p3]) {
      const listed = new Set(
        (await parentTeacherPublications(sql, parent))!.map(
          (r) => `${r.childName}|${r.chapterId}|${r.teacherName}|${r.version}`,
        ),
      );
      const fromReader = new Set<string>();
      for (const b of [w.sci, w.maths, w.other, w.gone]) {
        const bk = await getBookForViewer(sql, parent, b.id);
        if (!bk || bk.archived) continue;
        for (const ch of b.ch) {
          const r = await readChapter(sql, { id: parent, role: 'parent' }, bk, ch);
          for (const c of r?.perChild ?? [])
            for (const t of c.teachers) fromReader.add(`${c.childName}|${ch}|${t.authorName}|${t.version}`);
        }
      }
      expect([...listed].sort(), parent).toEqual([...fromReader].sort());
      expect(listed.size).toBeGreaterThan(0);
    }
  });

  it('a taken-down publication disappears for the owner and the second guardian, and returns on restoration', async () => {
    const id = await diagramOf(w.t, w.sci.ch[0]!, 1);
    expect(await takeDownDiagram(sql, w.sa, id, REASON)).toEqual({ ok: true });
    expect(await pubs(w.p1)).toEqual([`${A2}|own`]);
    expect(await pubs(w.p2)).toEqual([`${A2}|other`]);
    const bk = (await getBookForViewer(sql, w.p2, w.sci.id))!;
    expect((await readChapter(sql, { id: w.p2, role: 'parent' }, bk, w.sci.ch[0]!))!.perChild).toEqual([]);
    expect(await restoreDiagram(sql, w.sa, id, REASON)).toEqual({ ok: true });
    expect(await pubs(w.p1)).toEqual([`${A1}|own`, `${A2}|own`, `${B1}|own`]);
    expect(await pubs(w.p2)).toEqual([`${A1}|other`, `${A2}|other`]);
  });

  it('only the CURRENT version is listed: after the teacher publishes version 2, version 1 is gone from the list', async () => {
    expect((await publish(sql, w.t2, w.sci.ch[0]!)).ok).toBe(true); // T2's draft becomes v1 for A
    await write(w.t, w.sci.ch[0]!, 'T VERSION 2', true);
    const list = await pubs(w.p2);
    expect(list).toEqual([
      'Child A (sample)|P1 SCIENCE BOOK (sample)|1|Teacher One (sample)|v2|other',
      'Child A (sample)|P1 SCIENCE BOOK (sample)|1|Teacher Two (sample)|v1|other',
      `${A2}|other`,
    ]);
  });

  it('follows the existing rules: a publication stays after the teacher is unlinked (as for the student); a revoked guardian loses everything', async () => {
    const before = await pubs(w.p2);
    expect((await removeTeacher(sql, w.p1, w.t2)).ok).toBe(true);
    // Existing accepted rule (RD-1 tests): unlinking keeps the student's publication. The list shows what the student has.
    expect(await pubs(w.p2)).toEqual(before);
    const kid = (await getBookForViewer(sql, w.a, w.sci.id))!;
    expect(
      (await readChapter(sql, { id: w.a, role: 'student' }, kid, w.sci.ch[1]!))!.teachers.map((t) => t.authorName),
    ).toContain('Teacher Two (sample)');
    await sql`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE parent_id = ${w.p2} AND student_id = ${w.a}`;
    expect(await pubs(w.p2)).toEqual([]);
    expect(await getBookForViewer(sql, w.p2, w.sci.id)).toBeNull();
    expect((await pubs(w.p1)).length).toBeGreaterThan(0); // the owner is unaffected
  });
});

describe('Parent overview without the RD-1 schema', () => {
  it('both lists are unavailable (null), not empty and not an error', async () => {
    const d = await freshDatabase('rd1parent0', []);
    try {
      const p = await createAdult(d.sql, 'parent');
      expect(await parentOwnDiagramOverview(d.sql, p)).toBeNull();
      expect(await parentTeacherPublications(d.sql, p)).toBeNull();
    } finally {
      await d.drop();
    }
  });
});
