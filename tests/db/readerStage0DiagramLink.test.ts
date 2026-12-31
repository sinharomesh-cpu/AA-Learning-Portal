import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { getBookForViewer } from '@/server/books';
import { takeDownDiagram } from '@/server/conceptDiagramOversight';
import { chaptersWithDiagrams, publish, saveDraft, startDraft } from '@/server/conceptDiagrams';
import { singlePdfBook } from './bookFixtures';
import { freshDatabase, withoutRd1, type Pg } from './concurrency';
import { createAdult, createChild } from './helpers';
import { WITHOUT_RD1_DIAGRAMS } from './rd1Sql';

/**
 * RD-1D Stage 0 (S0-T13, S0-5): the chapter page shows its Concept diagram link exactly when the
 * unchanged RD-1 function chaptersWithDiagrams lists the chapter for this viewer: a published
 * diagram, none, every version taken down, and the readiness check failing (fail closed).
 * Synthetic accounts on throw-away databases.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  db = await freshDatabase('s0dl');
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
      explanation: 'What the chapter is about.',
      example: null,
      source: null,
      linkLabel: null,
    },
    {
      id: 'n0',
      parentId: 'centre',
      position: 0,
      title: 'Idea 0',
      explanation: 'A short synthetic explanation.',
      example: null,
      source: null,
      linkLabel: null,
    },
  ],
  links: [],
  sourceNote: null,
});

async function world(s: Pg) {
  const parent = await createAdult(s, 'parent');
  const child = await createChild(s, parent);
  const bookId = await singlePdfBook(s, parent, [child]);
  const view = (await getBookForViewer(s, child, bookId))!;
  const [c1, c2] = view.chapters;
  return { parent, child, bookId, view, c1: c1!.id, c2: c2!.id };
}

async function publishFor(s: Pg, parent: string, chapter: string) {
  expect((await startDraft(s, parent, chapter)).ok).toBe(true);
  expect((await saveDraft(s, parent, chapter, content('Plants (sample)'))).ok).toBe(true);
  expect((await publish(s, parent, chapter)).ok).toBe(true);
}

describe('RD-1D Stage 0 Concept diagram link', () => {
  it('is offered only for the chapter with a published diagram, for the child and the owner', async () => {
    const w = await world(sql);
    expect(await chaptersWithDiagrams(sql, { id: w.child, role: 'student' }, w.view)).toEqual([]);
    await publishFor(sql, w.parent, w.c1);
    expect(await chaptersWithDiagrams(sql, { id: w.child, role: 'student' }, w.view)).toEqual([w.c1]);
    const own = (await getBookForViewer(sql, w.parent, w.bookId))!;
    expect(await chaptersWithDiagrams(sql, { id: w.parent, role: 'parent' }, own)).toEqual([w.c1]);
  });

  it('is hidden again once every version is taken down', async () => {
    const w = await world(sql);
    await publishFor(sql, w.parent, w.c1);
    const [d] = await sql<{ id: string }[]>`
      SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${w.c1} AND status = 'published'`;
    const superadmin = await createAdult(sql, 'superadmin');
    const r = await takeDownDiagram(sql, superadmin, d!.id, 'Synthetic test take-down reason.');
    expect(r.ok).toBe(true);
    expect(await chaptersWithDiagrams(sql, { id: w.child, role: 'student' }, w.view)).toEqual([]);
  });

  it('is offered for a chapter with no pages: none uploaded, or its only file removed (BA finding 1)', async () => {
    // The data model allows a complete chapter of a chapter-files book with no files, and the
    // reader's chapter list drops removed files (stored_files.deleted_at), so both reach the reader
    // with no pages. RD-1 still lets the owner publish a diagram for such a chapter.
    const parent = await createAdult(sql, 'parent');
    const child = await createChild(sql, parent);
    const [bk] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
      VALUES (${parent}, 'Sample chapters book', 'maths', 'chapter_files') RETURNING id`;
    const [none] = await sql<{ id: string }[]>`
      INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 1, 'No pages (sample)') RETURNING id`;
    const [removed] = await sql<{ id: string }[]>`
      INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 2, 'Removed page (sample)') RETURNING id`;
    const png = Buffer.from('synthetic page');
    const [f] = await sql<{ id: string }[]>`
      INSERT INTO stored_files (owner_id, purpose, media_type, byte_size, sha256, file_name, body)
      VALUES (${parent}, 'book', 'image/png', ${png.length}, ${createHash('sha256').update(png).digest()},
              'page.png', ${png}) RETURNING id`;
    await sql`INSERT INTO book_chapter_files (chapter_id, position, file_id) VALUES (${removed!.id}, 1, ${f!.id})`;
    await sql`INSERT INTO book_children (book_id, student_id) VALUES (${bk!.id}, ${child})`;
    await sql`UPDATE books SET status = 'published' WHERE id = ${bk!.id}`;
    for (const c of [none!.id, removed!.id]) await publishFor(sql, parent, c);
    await sql`UPDATE stored_files SET deleted_at = now(), body = NULL WHERE id = ${f!.id}`;

    const view = (await getBookForViewer(sql, child, bk!.id))!;
    expect(view.chapters.map((c) => [c.title, c.files.length])).toEqual([
      ['No pages (sample)', 0],
      ['Removed page (sample)', 0],
    ]);
    expect(await chaptersWithDiagrams(sql, { id: child, role: 'student' }, view)).toEqual([none!.id, removed!.id]);
  });

  it('is never offered when the Concept Diagram readiness check fails', async () => {
    const bare = await withoutRd1('s0dlx', WITHOUT_RD1_DIAGRAMS);
    try {
      const w = await world(bare.sql);
      expect(await chaptersWithDiagrams(bare.sql, { id: w.child, role: 'student' }, w.view)).toEqual([]);
    } finally {
      await bare.drop();
    }
  });
});
