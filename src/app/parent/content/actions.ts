'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { FILE_PROBLEM_TEXT } from '@/server/files/prepare';
import {
  addChapterFile,
  archiveChapter,
  createChapterBook,
  createCompleteBook,
  discardChapter,
  editChapter,
  finishChapter,
  type ChapterUse,
  type FormRevision,
  type RangeProblem,
  removeChapterFile,
  setBookChapters,
  setBookStatus,
  startChapter,
} from '@/server/books';
import {
  BOOK_CHANGES_UNAVAILABLE,
  bookRevisionsInstalled,
  makeBookFormToken,
  readBookFormToken,
  STALE_FORM_MESSAGE,
  type BookFormKind,
} from '@/server/bookFormTokens';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { getRealSession } from '@/server/session';

/**
 * Parents' books (CR-17 PR B1; boards B1, B2). The parent comes from the session only; the server
 * functions check ownership, children, files and every chapter again. Nothing is saved until the
 * parent presses Save, and chapter names are always the parent's own (B-1).
 */

async function parentId(): Promise<string> {
  if (isDemoMode()) redirect('/parent/content');
  const real = await getRealSession();
  if (!real || real.session.role !== 'parent') redirect('/sign-in');
  return real.session.accountId;
}

/**
 * Rev 5 stale-form protection: the signed token is checked BEFORE anything else (no write, no
 * audit) for a missing, malformed, tampered, expired, wrong-kind, wrong-book or wrong-parent token;
 * its revision is then compared inside the book transaction, after the per-book lock.
 */
function checkedForm(
  token: unknown,
  kind: BookFormKind,
  bookId: string,
  parent: string,
): { form: FormRevision; message?: undefined } | { form?: undefined; message: string } {
  const t = readBookFormToken(token, { kind, bookId, parentId: parent });
  if (!t.ok) return { message: STALE_FORM_MESSAGE };
  // Q1: a token issued while the revision table was not installed carries no revision. Fail closed.
  if (t.revision === null) return { message: BOOK_CHANGES_UNAVAILABLE };
  return { form: { revision: t.revision } };
}
/** Q2: the next token of the upload chain, for exactly the revision the step just produced. */
function nextChain(bookId: string, parent: string, form: FormRevision): string {
  return makeBookFormToken({ kind: 'upload', bookId, parentId: parent, revision: form.next ?? form.revision });
}

export type ActionResult<T = object> =
  | ({ ok: true } & T)
  // `stale`: the upload chain's token was refused; every later step would be refused too.
  | { ok: false; message: string; index?: number; bookId?: string; stale?: boolean };

const RANGE_TEXT: Record<RangeProblem, string> = {
  title: 'needs a title (up to 200 characters).',
  number: 'needs its own chapter number (1 to 999).',
  pages: 'needs a first and last PDF page inside the book, with the last not before the first.',
  overlap: 'shares pages with another chapter.',
  too_many: '',
};

function rangeText(problem: RangeProblem, index: number, rows: unknown): string {
  if (problem === 'too_many') return 'Add between 1 and 200 chapters, or choose "Use as it is".';
  const n = Array.isArray(rows) ? Number((rows[index] as { number?: unknown } | undefined)?.number) : NaN;
  return `Chapter ${Number.isInteger(n) ? n : index + 1} ${RANGE_TEXT[problem]}`;
}

const UPLOAD_TEXT: Record<string, string> = {
  ...FILE_PROBLEM_TEXT,
  upload_missing: 'The upload did not finish. Please choose the file again.',
  space_full: "Your family's space for books and homework is full. Archive an old book or ask the AA Pro team.",
  storage_full:
    "New files can't be added right now because AA Pro's test storage is nearly full. Nothing you have already added is affected.",
  daily_limit: 'You have reached today’s upload limit. Please try again tomorrow.',
  not_allowed: 'Your account cannot add books.',
};
const uploadText = (reason: string) =>
  UPLOAD_TEXT[reason] ?? 'The upload stopped. Check your connection and try again.';

const done = (bookId?: string) => {
  revalidatePath('/parent/content');
  if (bookId) revalidatePath(`/parent/content/books/${bookId}`);
};

export async function createCompleteBookAction(input: {
  uploadId: string;
  title: string;
  subject: string;
  childIds: string[];
  pageCount: number;
  pageOffset: number | null;
  split: 'none' | 'chapters';
  method: string | null;
  chapters: unknown[];
  publish: boolean;
  confirmed: boolean;
}): Promise<ActionResult<{ bookId: string }>> {
  const me = await parentId();
  if (input.confirmed !== true)
    return { ok: false, message: 'Please tick the box to confirm you may use this material.' };
  const r = await createCompleteBook(db(), me, input);
  if (r.ok) {
    done(r.bookId);
    return { ok: true, bookId: r.bookId };
  }
  switch (r.reason) {
    case 'chapters':
      return { ok: false, message: rangeText(r.problem, r.index, input.chapters), index: r.index };
    case 'duplicate':
      return {
        ok: false,
        message: `You've already uploaded this file as "${r.title}".`,
        bookId: r.bookId,
      };
    case 'children':
      return { ok: false, message: 'Choose your own children only.' };
    case 'not_pdf':
      return { ok: false, message: 'A complete book must be one PDF. For photos, add the book chapter by chapter.' };
    case 'invalid':
      return { ok: false, message: 'Check the title and subject, then try again.' };
    default:
      return { ok: false, message: uploadText(r.reason) };
  }
}

/** Shown when a book change kept clashing with another change at the same moment (40P01/40001). */
const BOOK_BUSY = 'This book was being changed at the same moment, so nothing was saved. Please try again.';

export async function setBookChaptersAction(
  bookId: string,
  input: { chapters: unknown[]; method: string | null; pageOffset: number | null },
  formToken?: string,
): Promise<ActionResult> {
  const me = await parentId();
  const checked = checkedForm(formToken, 'chapters', bookId, me);
  if (!checked.form) return { ok: false, message: checked.message };
  const form = checked.form;
  const r = await setBookChapters(db(), me, bookId, input, new Date(), form);
  if (r.ok) {
    done(bookId);
    return { ok: true };
  }
  if (r.reason === 'chapters')
    return { ok: false, message: rangeText(r.problem, r.index, input.chapters), index: r.index };
  if (r.reason === 'busy') return { ok: false, message: BOOK_BUSY };
  if (r.reason === 'stale') return { ok: false, message: STALE_FORM_MESSAGE };
  if (r.reason === 'in_use') return { ok: false, message: IN_USE_TEXT[r.use] };
  return { ok: false, message: 'This book could not be changed. Reload the page and try again.' };
}

/** F-2: a re-split that would replace a chapter already in use. Never names other people. */
const IN_USE_TEXT: Record<ChapterUse, string> = {
  diagrams:
    'Nothing was changed: a chapter whose pages would change already has a concept diagram. You can still rename or renumber chapters whose pages stay the same.',
  lessons:
    'Nothing was changed: a chapter whose pages would change is part of a lesson. You can still rename or renumber chapters whose pages stay the same.',
  shares:
    'Nothing was changed: a chapter whose pages would change was shared for a lesson. You can still rename or renumber chapters whose pages stay the same.',
  homework:
    'Nothing was changed: a chapter whose pages would change is used in homework. You can still rename or renumber chapters whose pages stay the same.',
};

/** L-2: archiving a chapter that is in use. Never names other people. */
const ARCHIVE_IN_USE_TEXT: Record<ChapterUse, string> = {
  diagrams: 'Nothing was changed: this chapter has a concept diagram, so it cannot be archived.',
  lessons: 'Nothing was changed: this chapter is part of a lesson, so it cannot be archived.',
  shares: 'Nothing was changed: this chapter was shared for a lesson, so it cannot be archived.',
  homework: 'Nothing was changed: this chapter is used in homework, so it cannot be archived.',
};

export async function createChapterBookAction(input: {
  title: string;
  subject: string;
  childIds: string[];
}): Promise<ActionResult<{ bookId: string; chain: string }>> {
  const me = await parentId();
  // Q1: the upload flow's later steps are revision-protected; do not start a book that cannot continue.
  if (!(await bookRevisionsInstalled(db()))) return { ok: false, message: BOOK_CHANGES_UNAVAILABLE };
  const r = await createChapterBook(db(), me, input);
  if (r.ok && r.id) {
    done(r.id);
    // Q2: the chain starts at the new book's first state (no change has been made to it yet).
    return { ok: true, bookId: r.id, chain: nextChain(r.id, me, { revision: '0' }) };
  }
  if (!r.ok && r.reason === 'children') return { ok: false, message: 'Choose your own children only.' };
  return { ok: false, message: 'Add a book title (up to 200 characters) and choose a subject.' };
}

export async function startChapterAction(
  bookId: string,
  input: { number: number; title: string; description: string; origin: 'typed' | 'file_name' },
  chain?: string,
): Promise<ActionResult<{ chapterId: string; chain: string }>> {
  const me = await parentId();
  const checked = checkedForm(chain, 'upload', bookId, me);
  if (!checked.form) return { ok: false, message: checked.message, stale: true };
  const form = checked.form;
  const r = await startChapter(db(), me, bookId, input, new Date(), form);
  if (r.ok) return { ok: true, chapterId: r.chapterId, chain: nextChain(bookId, me, form) };
  if (r.reason === 'stale') return { ok: false, message: STALE_FORM_MESSAGE, stale: true };
  if (r.reason === 'number_taken') {
    return {
      ok: false,
      message: `Chapter ${input.number} is already in this book. Choose another number, or archive the old chapter first.`,
    };
  }
  if (r.reason === 'invalid') {
    return {
      ok: false,
      message: 'Each chapter needs a number (1 to 999) and a title; descriptions up to 500 characters.',
    };
  }
  return { ok: false, message: 'This book could not be changed. Reload the page and try again.' };
}

export async function addChapterFileAction(
  chapterId: string,
  uploadId: string,
): Promise<ActionResult<{ fileId: string }>> {
  const me = await parentId();
  const r = await addChapterFile(db(), me, chapterId, uploadId);
  if (r.ok) return { ok: true, fileId: r.fileId };
  switch (r.reason) {
    case 'too_many_photos':
      return {
        ok: false,
        message:
          'This chapter has 30 photos, the most for one chapter. Upload the rest as the next chapter, or as a PDF.',
      };
    case 'mixed':
      return { ok: false, message: 'A chapter is one PDF, or photos of its pages, not both.' };
    case 'duplicate':
      return {
        ok: false,
        message: `This file is already in "${r.title}". Remove it from this upload.`,
        bookId: r.bookId,
      };
    case 'not_found':
      return { ok: false, message: 'This chapter could not be found. Reload the page and try again.' };
    default:
      return { ok: false, message: uploadText(r.reason) };
  }
}

export async function removeChapterFileAction(chapterId: string, fileId: string): Promise<ActionResult> {
  const me = await parentId();
  const r = await removeChapterFile(db(), me, chapterId, fileId);
  return r.ok ? { ok: true } : { ok: false, message: 'This page could not be removed. Reload the page and try again.' };
}

export async function finishChapterAction(
  bookId: string,
  chapterId: string,
  order: string[],
  chain?: string,
): Promise<ActionResult<{ chain: string }>> {
  const me = await parentId();
  const checked = checkedForm(chain, 'upload', bookId, me);
  if (!checked.form) return { ok: false, message: checked.message, stale: true };
  // One object: finishChapter records the revision it produced on it, and the next token names that.
  const form = { ...checked.form, bookId };
  const r = await finishChapter(db(), me, chapterId, order, new Date(), form);
  if (r.ok) {
    done(bookId);
    return { ok: true, chain: nextChain(bookId, me, form) };
  }
  if (r.reason === 'stale') return { ok: false, message: STALE_FORM_MESSAGE, stale: true };
  return {
    ok: false,
    message:
      r.reason === 'no_files'
        ? 'Add a PDF or at least one photo to this chapter.'
        : 'This chapter could not be saved. Reload the page and try again.',
  };
}

export async function discardChapterAction(chapterId: string): Promise<ActionResult> {
  const me = await parentId();
  const r = await discardChapter(db(), me, chapterId);
  if (!r.ok && r.reason === 'has_diagram') {
    // L-1: nothing is removed while the chapter has a concept diagram.
    return {
      ok: false,
      message: 'This unfinished chapter has a concept diagram, so it was kept. Discard the diagram first.',
    };
  }
  return { ok: true };
}

export async function publishBookAction(bookId: string, publish: boolean, formToken?: string): Promise<ActionResult> {
  const me = await parentId();
  const checked = checkedForm(formToken, 'publish', bookId, me);
  if (!checked.form) return { ok: false, message: checked.message };
  const form = checked.form;
  const r = await setBookStatus(db(), me, bookId, { publish }, new Date(), form);
  if (r.ok) {
    done(bookId);
    return { ok: true };
  }
  if (r.reason === 'stale') return { ok: false, message: STALE_FORM_MESSAGE };
  return {
    ok: false,
    message:
      r.reason === 'invalid'
        ? 'Choose at least one child, and add at least one chapter, before publishing.'
        : r.reason === 'busy'
          ? BOOK_BUSY
          : 'This book could not be changed. Reload the page and try again.',
  };
}

/**
 * The add-chapters upload flow (board B2) publishes the book it has just added chapters to. Q2 (PO
 * direction 14 Nov 2026): it is the last link of the upload chain. Its token must be the one the
 * last successful upload step returned, so a change made to the book from another tab at any point
 * during the upload is detected here and nothing is published.
 */
export async function publishAfterChaptersAction(bookId: string, chain?: string): Promise<ActionResult> {
  const me = await parentId();
  const checked = checkedForm(chain, 'upload', bookId, me);
  if (!checked.form) return { ok: false, message: checked.message, stale: true };
  const r = await setBookStatus(db(), me, bookId, { publish: true }, new Date(), checked.form);
  if (r.ok) {
    done(bookId);
    return { ok: true };
  }
  if (r.reason === 'stale') return { ok: false, message: STALE_FORM_MESSAGE, stale: true };
  return {
    ok: false,
    message:
      r.reason === 'invalid'
        ? 'Choose at least one child, and add at least one chapter, before publishing.'
        : r.reason === 'busy'
          ? BOOK_BUSY
          : 'This book could not be changed. Reload the page and try again.',
  };
}

// ---------------------------------------------------------------- forms on the book page

export interface BookFormState {
  error?: string;
  notice?: string;
  at?: number;
}

const str = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === 'string' ? v : '';
};

export async function bookChildrenAction(_: BookFormState, fd: FormData): Promise<BookFormState> {
  const me = await parentId();
  const bookId = str(fd, 'bookId');
  const childIds = fd.getAll('child').filter((v): v is string => typeof v === 'string');
  const checked = checkedForm(fd.get('formToken'), 'children', bookId, me);
  if (!checked.form) return { error: checked.message, at: Date.now() };
  const form = checked.form;
  const r = await setBookStatus(
    db(),
    me,
    bookId,
    { childIds, ...(childIds.length === 0 ? { publish: false } : {}) },
    new Date(),
    form,
  );
  if (!r.ok) {
    return {
      error:
        r.reason === 'stale' ? STALE_FORM_MESSAGE : r.reason === 'busy' ? BOOK_BUSY : 'Choose your own children only.',
      at: Date.now(),
    };
  }
  done(bookId);
  return {
    notice: childIds.length ? 'Saved.' : 'Saved. With no child chosen, the book is back to draft.',
    at: Date.now(),
  };
}

export async function archiveBookAction(_: BookFormState, fd: FormData): Promise<BookFormState> {
  const me = await parentId();
  const bookId = str(fd, 'bookId');
  const restore = str(fd, 'restore') === '1';
  const checked = checkedForm(fd.get('formToken'), 'archive', bookId, me);
  if (!checked.form) return { error: checked.message, at: Date.now() };
  const form = checked.form;
  const r = await setBookStatus(db(), me, bookId, restore ? { restore: true } : { archive: true }, new Date(), form);
  if (!r.ok) {
    return {
      error:
        r.reason === 'stale' ? STALE_FORM_MESSAGE : r.reason === 'busy' ? BOOK_BUSY : 'This book could not be changed.',
      at: Date.now(),
    };
  }
  done(bookId);
  return { notice: restore ? 'Restored.' : 'Archived. Children and teachers can no longer open it.', at: Date.now() };
}

export async function editChapterAction(_: BookFormState, fd: FormData): Promise<BookFormState> {
  const me = await parentId();
  const bookId = str(fd, 'bookId');
  const checked = checkedForm(fd.get('formToken'), 'chapter_edit', bookId, me);
  if (!checked.form) return { error: checked.message, at: Date.now() };
  const form = checked.form;
  const r = await editChapter(
    db(),
    me,
    str(fd, 'chapterId'),
    { number: str(fd, 'number'), title: str(fd, 'title'), description: str(fd, 'description') },
    new Date(),
    { ...form, bookId },
  );
  if (!r.ok) {
    return {
      error:
        r.reason === 'stale'
          ? STALE_FORM_MESSAGE
          : r.reason === 'number_taken'
            ? 'Another chapter already has this number.'
            : 'Each chapter needs a number (1 to 999) and a title; descriptions up to 500 characters.',
      at: Date.now(),
    };
  }
  done(bookId);
  return { notice: 'Chapter saved.', at: Date.now() };
}

export async function archiveChapterAction(_: BookFormState, fd: FormData): Promise<BookFormState> {
  const me = await parentId();
  const bookId = str(fd, 'bookId');
  const checked = checkedForm(fd.get('formToken'), 'chapter_archive', bookId, me);
  if (!checked.form) return { error: checked.message, at: Date.now() };
  const form = checked.form;
  const r = await archiveChapter(db(), me, str(fd, 'chapterId'), new Date(), { ...form, bookId });
  if (!r.ok) {
    return {
      error:
        r.reason === 'stale'
          ? STALE_FORM_MESSAGE
          : r.reason === 'in_use'
            ? ARCHIVE_IN_USE_TEXT[r.use]
            : 'This chapter could not be archived.',
      at: Date.now(),
    };
  }
  done(bookId);
  return { notice: 'Chapter archived.', at: Date.now() };
}
