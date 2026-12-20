/**
 * RD-1D Stage 0: which pages of a continuous chapter are drawn, and how each page is labelled.
 * Pure functions, so the reader's memory limit and its markers can be tested without pdf.js.
 */

/** RC / S0-3: never more than this many pages drawn at once, however long the chapter. */
export const MAX_DRAWN = 12;

/** One page's place in the column, in CSS pixels from the top of the document. */
export interface PageBox {
  top: number;
  height: number;
}

/**
 * The page being read: the one under the reading line, a quarter of the way down the view.
 * Returns an index into `boxes` (0 when there are none or the line is above the first page).
 */
export function pageAt(boxes: readonly PageBox[], viewTop: number, viewHeight: number): number {
  if (!boxes.length) return 0;
  const line = viewTop + viewHeight / 4;
  let found = 0;
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i]!.top <= line) found = i;
    else break;
  }
  return found;
}

/**
 * The pages to keep drawn: those within one view's height above and below what is on screen,
 * capped at `max`, kept closest to the page being read. Sorted by index.
 */
export function pagesToDraw(
  boxes: readonly PageBox[],
  viewTop: number,
  viewHeight: number,
  max: number = MAX_DRAWN,
): number[] {
  if (!boxes.length || max <= 0) return [];
  const margin = Math.max(viewHeight, 0);
  const from = viewTop - margin;
  const to = viewTop + viewHeight + margin;
  const near: number[] = [];
  boxes.forEach((b, i) => {
    if (b.top + b.height >= from && b.top <= to) near.push(i);
  });
  const reading = pageAt(boxes, viewTop, viewHeight);
  if (!near.includes(reading)) near.push(reading);
  if (near.length <= max) return near.sort((a, b) => a - b);
  return near
    .sort((a, b) => Math.abs(a - reading) - Math.abs(b - reading) || a - b)
    .slice(0, max)
    .sort((a, b) => a - b);
}

/**
 * The printed (book) page number for a PDF page, or null when the book has no page offset or the
 * PDF page comes before book page 1. `pageOffset` is the PDF page that carries book page 1.
 */
export function bookPageOf(pdfPage: number, pageOffset: number | null): number | null {
  if (!pageOffset) return null;
  const printed = pdfPage - pageOffset + 1;
  return printed >= 1 ? printed : null;
}

/** S0-2: the passive marker shown above each page, e.g. "PDF page 3 · book page 2". */
export function pageMarker(pdfPage: number, pageOffset: number | null): string {
  const printed = bookPageOf(pdfPage, pageOffset);
  return printed ? `PDF page ${pdfPage} · book page ${printed}` : `PDF page ${pdfPage}`;
}

/** S0-10: what a screen reader announces for a page, e.g. "PDF page 3, book page 2". */
export function pageLabel(pdfPage: number, pageOffset: number | null): string {
  const printed = bookPageOf(pdfPage, pageOffset);
  return printed ? `PDF page ${pdfPage}, book page ${printed}` : `PDF page ${pdfPage}`;
}

/** The chapter's range as the reader states it, e.g. "book pages 2–7" or "pages 3–8". */
export function rangeText(from: number, to: number, pageOffset: number | null): string {
  const a = bookPageOf(from, pageOffset);
  const b = bookPageOf(to, pageOffset);
  if (a && b) return from === to ? `book page ${a}` : `book pages ${a}–${b}`;
  return from === to ? `page ${from}` : `pages ${from}–${to}`;
}

/** The reader's position line in Read full chapter, e.g. "Reading book page 2 of pages 2–7". */
export function readingText(pdfPage: number, from: number, to: number, pageOffset: number | null): string {
  const printed = bookPageOf(pdfPage, pageOffset);
  const a = bookPageOf(from, pageOffset);
  const b = bookPageOf(to, pageOffset);
  if (printed && a && b) return `Reading book page ${printed} of pages ${a}–${b}`;
  return `Reading page ${pdfPage - from + 1} of ${to - from + 1}`;
}

/** Where the reader is inside a page, so zoom can keep them there (RC-5). */
export interface Anchor {
  index: number;
  /** 0 = top of the page, 1 = bottom. */
  fraction: number;
}

export function anchorFor(boxes: readonly PageBox[], viewTop: number, viewHeight: number): Anchor {
  const index = pageAt(boxes, viewTop, viewHeight);
  const b = boxes[index];
  if (!b || b.height <= 0) return { index, fraction: 0 };
  const line = viewTop + viewHeight / 4;
  return { index, fraction: Math.min(1, Math.max(0, (line - b.top) / b.height)) };
}

/** The scroll position that puts the anchor back under the reading line after a re-layout. */
export function scrollFor(boxes: readonly PageBox[], anchor: Anchor, viewHeight: number): number {
  const b = boxes[anchor.index];
  if (!b) return 0;
  return Math.max(0, b.top + anchor.fraction * b.height - viewHeight / 4);
}
