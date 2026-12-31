import { afterAll, describe, expect, it } from 'vitest';
import { getBookForViewer, noteRefusedBook } from '@/server/books';
import { fileOutline, readFilePiece } from '@/server/files/pieces';
import { singlePdfBook } from './bookFixtures';
import { activeLink, createAdult, createChild, testDb } from './helpers';

/**
 * RD-1D Stage 0 (S0-T12, RC-8, S0-8): the reader keeps the existing book access rules. The chapter
 * page and both views use getBookForViewer, and every file piece goes through the same check
 * (fileOutline / readFilePiece behind /files/[id]). Synthetic accounts on a throw-away database.
 */
const sql = testDb();
afterAll(() => sql.end());

async function approvedTeacher(subjects: string[]) {
  const t = await createAdult(sql, 'teacher');
  const sa = await createAdult(sql, 'superadmin');
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t}, 'self_registered', 'approved', ${subjects}, ${[5]}, ${sa}, now())`;
  return t;
}

async function world() {
  const parent = await createAdult(sql, 'parent');
  const child = await createChild(sql, parent);
  await sql`UPDATE student_profiles SET subjects = ${['science', 'maths']} WHERE account_id = ${child}`;
  const sibling = await createChild(sql, parent); // in the family, but not given the book
  const guardian = await createAdult(sql, 'parent');
  await sql`INSERT INTO guardian_links (parent_id, student_id) VALUES (${guardian}, ${child})`;
  const bookId = await singlePdfBook(sql, parent, [child]);
  const [b] = await sql<{ file_id: string }[]>`SELECT file_id FROM books WHERE id = ${bookId}`;
  const science = await approvedTeacher(['science']);
  await activeLink(sql, { teacher: science, child, parent, subjects: ['science'] });
  const mathsOnly = await approvedTeacher(['maths']);
  await activeLink(sql, { teacher: mathsOnly, child, parent, subjects: ['maths'] });
  const unlinked = await approvedTeacher(['science']);
  const otherParent = await createAdult(sql, 'parent');
  const otherChild = await createChild(sql, otherParent);
  const admin = await createAdult(sql, 'admin');
  const superadmin = await createAdult(sql, 'superadmin');
  return {
    bookId,
    fileId: b!.file_id,
    readers: { owner: parent, child, guardian, linkedTeacher: science },
    refused: { sibling, mathsOnly, unlinked, otherParent, otherChild, admin, superadmin },
  };
}

describe('RD-1D Stage 0 reader access (unchanged rules)', () => {
  it('lets the owner, the child, a guardian and a linked teacher in the subject read, pieces included', async () => {
    const w = await world();
    for (const [who, id] of Object.entries(w.readers)) {
      const view = await getBookForViewer(sql, id, w.bookId);
      expect(view, who).not.toBeNull();
      expect(
        view!.chapters.map((c) => c.number),
        who,
      ).toEqual([1, 2]);
      expect(view!.canDownload, who).toBe(who === 'owner');
      const outline = await fileOutline(sql, id, w.fileId);
      expect(outline, who).not.toBeNull();
      expect(await readFilePiece(sql, id, w.fileId, 0), who).not.toBeNull();
    }
  });

  it('refuses everyone else, Admin and Super Admin included, for the book and for every file piece', async () => {
    const w = await world();
    for (const [who, id] of Object.entries(w.refused)) {
      expect(await getBookForViewer(sql, id, w.bookId), who).toBeNull();
      expect(await fileOutline(sql, id, w.fileId), who).toBeNull();
      expect(await readFilePiece(sql, id, w.fileId, 0), who).toBeNull();
    }
  });

  it('records each refusal, as the book page does before showing "not found"', async () => {
    const w = await world();
    const before = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'BOOK_READ_REFUSED' AND details->>'bookId' = ${w.bookId}`;
    for (const id of Object.values(w.refused)) await noteRefusedBook(sql, id, w.bookId);
    const after = await sql<{ n: number; actors: string[] }[]>`
      SELECT count(*)::int AS n, array_agg(actor_id::text) AS actors FROM audit_events
      WHERE event_type = 'BOOK_READ_REFUSED' AND details->>'bookId' = ${w.bookId}`;
    expect(after[0]!.n - before[0]!.n).toBe(Object.keys(w.refused).length);
    expect(new Set(after[0]!.actors)).toEqual(new Set(Object.values(w.refused)));
  });

  it('stops a teacher once the link ends, and a child once the book is unpublished', async () => {
    const w = await world();
    await sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${w.readers.linkedTeacher}`;
    expect(await getBookForViewer(sql, w.readers.linkedTeacher, w.bookId)).toBeNull();
    expect(await fileOutline(sql, w.readers.linkedTeacher, w.fileId)).toBeNull();
    await sql`UPDATE books SET status = 'draft' WHERE id = ${w.bookId}`;
    expect(await getBookForViewer(sql, w.readers.child, w.bookId)).toBeNull();
    expect(await fileOutline(sql, w.readers.child, w.fileId)).toBeNull();
    expect(await getBookForViewer(sql, w.readers.owner, w.bookId)).not.toBeNull();
  });
});
