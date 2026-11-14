import { randomUUID } from 'node:crypto';
import { createCompleteBook, setBookChapters } from '@/server/books';
import { PIECE_BYTES, stagePiece } from '@/server/files/pieces';
import type { Pg } from './concurrency';

/** Single-PDF book fixtures shared by the RD-1 remediation tests (generated sample PDF; synthetic). */
const samplePdf = () =>
  Buffer.from(
    `%PDF-1.4\n% sample ${randomUUID()}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
  );

export async function upload(sql: Pg, owner: string): Promise<string> {
  const uploadId = randomUUID();
  const file = samplePdf();
  const total = Math.ceil(file.length / PIECE_BYTES);
  for (let i = 0; i < total; i += 1) {
    const r = await stagePiece(
      sql,
      owner,
      {
        uploadId,
        part: i,
        total,
        fileName: 'Science sample book.pdf',
        bytes: file.subarray(i * PIECE_BYTES, (i + 1) * PIECE_BYTES),
      },
      new Date(),
    );
    if (!r.ok) throw new Error(r.reason);
  }
  return uploadId;
}

export const CHAPTERS = [
  { number: 1, title: 'Plants around us', firstPage: 3, lastPage: 10, origin: 'bookmarks' },
  { number: 2, title: 'Water', firstPage: 11, lastPage: 20, origin: 'bookmarks' },
];
export const RESPLIT = [
  { number: 1, title: 'Plants', firstPage: 3, lastPage: 8, origin: 'typed' },
  { number: 2, title: 'Water and air', firstPage: 9, lastPage: 20, origin: 'typed' },
];

/** A published single-PDF book (24 pages), given to `childIds`, already split into CHAPTERS. */
export async function singlePdfBook(sql: Pg, parent: string, childIds: string[]): Promise<string> {
  const r = await createCompleteBook(sql, parent, {
    uploadId: await upload(sql, parent),
    title: 'Science sample book',
    subject: 'science',
    childIds,
    pageCount: 24,
    split: 'none',
    publish: true,
  });
  if (!r.ok) throw new Error(JSON.stringify(r));
  const s = await setBookChapters(sql, parent, r.bookId, { chapters: CHAPTERS, method: 'bookmarks', pageOffset: null });
  if (!s.ok) throw new Error(JSON.stringify(s));
  return r.bookId;
}
