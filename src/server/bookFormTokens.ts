import 'server-only';
import { keyedHash, safeEqual } from './auth/tokens';
import type { Db } from './db/client';

/**
 * Stale-form protection for the parent's book page (RD-1 Rev 5, NEW LOCAL IMPLEMENTATION).
 *
 * Each form on the page carries a signed token naming: the token format version, the form kind,
 * the book, the parent, the book's revision when the page was rendered, and the issue time. The
 * signature is keyedHash (HMAC-SHA-256 with the server secret) and is compared with safeEqual.
 *
 *  - Before any write or audit, the action rejects a missing, malformed, tampered, expired,
 *    wrong-kind, wrong-book or wrong-parent token (readBookFormToken).
 *  - Inside the per-book transaction, after the per-book lock, the token's revision must equal the
 *    book's current revision (books.ts bookTransaction); otherwise nothing is written.
 *  - The revision is a counter in book_revisions that every successful book change increments
 *    under the per-book lock, so it only moves forward: A -> B -> A leaves a higher revision, and a
 *    form rendered at A is stale.
 *
 * book_revisions comes from the candidate rd1_book_revisions.CANDIDATE.sql (not yet an approved
 * migration). Q1 (PO direction 14 Nov 2026): WITHOUT that table every protected book change FAILS
 * CLOSED: the action layer refuses a token that carries no revision, and the transaction refuses
 * any form when no revision can be read. Synthetic secrets only in tests.
 */

export const STALE_FORM_MESSAGE =
  'This book was updated elsewhere. Please refresh the page and review the latest changes before saving again.';

export const BOOK_FORM_KINDS = [
  'publish',
  'children',
  'archive',
  'chapters',
  'chapter_edit',
  'chapter_archive',
  // Q2 (PO direction 14 Nov 2026): the continuation token of the add-chapters upload flow. Each
  // step that changes the book checks the token and hands back a new one for the revision it made.
  'upload',
] as const;
export type BookFormKind = (typeof BOOK_FORM_KINDS)[number];

const VERSION = 'bf1';
const PURPOSE = 'aa_pro.book_form';
/** How long a rendered form stays usable (engineering default; a stale revision is refused sooner). */
export const BOOK_FORM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The book's current revision ('0' if it has never changed); null when book_revisions is not installed. */
export async function bookRevision(sql: Db, bookId: string): Promise<string | null> {
  const [t] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('public.book_revisions') IS NOT NULL AS ok`;
  if (!t?.ok) return null;
  const [r] = await sql<
    Array<{ revision: string }>
  >`SELECT revision::text FROM book_revisions WHERE book_id = ${bookId}`;
  return r?.revision ?? '0';
}

function sign(payload: string): string {
  return keyedHash(PURPOSE, payload).toString('base64url');
}

export function makeBookFormToken(
  f: { kind: BookFormKind; bookId: string; parentId: string; revision: string | null },
  now: Date = new Date(),
): string {
  const payload = [VERSION, f.kind, f.bookId, f.parentId, f.revision ?? 'none', String(now.getTime())].join('.');
  return `${payload}.${sign(payload)}`;
}

/** Issues a token for one form, at the book's current revision. */
export async function issueBookFormToken(
  sql: Db,
  f: { kind: BookFormKind; bookId: string; parentId: string },
  now: Date = new Date(),
): Promise<string> {
  return makeBookFormToken({ ...f, revision: await bookRevision(sql, f.bookId) }, now);
}

export type TokenCheck = { ok: true; revision: string | null } | { ok: false };

/**
 * Stateless checks, before anything else: shape, signature, version, kind, book, parent, age.
 * `revision` is what the transaction must find (null: book_revisions was not installed at issue).
 */
export function readBookFormToken(
  token: unknown,
  expect: { kind: BookFormKind; bookId: string; parentId: string },
  now: Date = new Date(),
): TokenCheck {
  if (typeof token !== 'string' || token.length > 400) return { ok: false };
  const parts = token.split('.');
  if (parts.length !== 7) return { ok: false };
  const [version, kind, bookId, parentId, revision, issued, sig] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const expected = Buffer.from(sign(parts.slice(0, 6).join('.')), 'base64url');
  const given = Buffer.from(sig, 'base64url');
  if (!safeEqual(given, expected)) return { ok: false };
  if (version !== VERSION || kind !== expect.kind) return { ok: false };
  if (!UUID.test(bookId) || bookId !== expect.bookId || !UUID.test(parentId) || parentId !== expect.parentId)
    return { ok: false };
  if (!(revision === 'none' || /^(0|[1-9][0-9]{0,18})$/.test(revision))) return { ok: false };
  const at = Number(issued);
  if (!Number.isSafeInteger(at) || at > now.getTime() + 60_000 || now.getTime() - at > BOOK_FORM_TOKEN_TTL_MS)
    return { ok: false };
  return { ok: true, revision: revision === 'none' ? null : revision };
}

export const BOOK_CHANGES_UNAVAILABLE = 'Book changes are not available right now. Nothing was changed.';

/** True when the revision table is installed (protected book changes are possible at all). */
export async function bookRevisionsInstalled(sql: Db): Promise<boolean> {
  const [t] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('public.book_revisions') IS NOT NULL AS ok`;
  return t?.ok === true;
}
