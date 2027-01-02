/**
 * Book wording shared by the book pickers (D-2, D-3; BA defect review 1 Jan 2027).
 */

/** "1 chapter", "2 chapters", "0 chapters". */
export function chapterCount(n: number): string {
  return `${n} ${n === 1 ? 'chapter' : 'chapters'}`;
}

/** A book in a book picker: "Mathematics – Class 4 · 1 chapter". */
export function bookOptionLabel(title: string, chapters: number): string {
  return `${title} · ${chapterCount(chapters)}`;
}

/** Help under every "Book title" field (D-3; wording approved by the BA/PO). */
export const BOOK_TITLE_HINT = 'Enter a name that identifies your book, for example, Mathematics – Class 4.';
