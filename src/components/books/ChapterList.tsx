'use client';

import type { MouseEvent } from 'react';
import { buttonClasses } from '@/components/Button';
import { rangeText } from '@/lib/pageWindow';
import { type ReaderChapter, readerHref } from './BookReader';

/** "Book pages 2–7 · 6 pages", "Page photos · 5 pages" or "PDF file". */
export function chapterPagesText(chapter: ReaderChapter, whole: boolean, pageOffset: number | null): string {
  if (whole && chapter.firstPage && chapter.lastPage) {
    const n = chapter.lastPage - chapter.firstPage + 1;
    const range = rangeText(chapter.firstPage, chapter.lastPage, pageOffset);
    return `${range.charAt(0).toUpperCase()}${range.slice(1)} · ${n} ${n === 1 ? 'page' : 'pages'}`;
  }
  if (chapter.files.some((f) => f.mediaType === 'application/pdf')) return 'PDF file';
  const n = chapter.files.length;
  return n ? `Page photos · ${n} ${n === 1 ? 'page' : 'pages'}` : 'No pages yet';
}

/** Opens a chapter in place (history.pushState) unless the reader asks for a new tab or window. */
export function inPlace(e: MouseEvent<HTMLAnchorElement>, open: () => void) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  open();
}

/**
 * RD-1D Stage 0 (S0-D2): the book page lists the chapters first. Each row opens the chapter page
 * at the existing address `/books/[bookId]?chapter=[id]`. A small note marks chapters with a
 * Concept diagram for this viewer; the diagram itself opens from the chapter page or from the
 * RD-1 Concept diagrams list below, which is unchanged.
 */
export function ChapterList({
  bookId,
  title,
  whole,
  pageOffset,
  chapters,
  diagrams,
  missing,
  onOpen,
}: {
  bookId: string;
  title: string;
  whole: boolean;
  pageOffset: number | null;
  chapters: ReaderChapter[];
  diagrams: Set<string>;
  missing: boolean;
  onOpen: (chapterId: string) => void;
}) {
  return (
    <section aria-labelledby="chapters-h" className="flex flex-col gap-3">
      {missing ? (
        <p role="status" className="m-0 rounded-[16px] border border-card-border bg-surface-container-low p-4">
          That chapter isn’t available.
        </p>
      ) : null}
      <h2 id="chapters-h" data-chapter-heading tabIndex={-1} className="m-0 text-[20px] font-bold leading-7">
        Chapters
      </h2>
      <ol aria-label={`Chapters of ${title}`} className="m-0 flex list-none flex-col gap-2 p-0">
        {chapters.map((c) => {
          const href = readerHref(bookId, c.id, 'read');
          return (
            <li
              key={c.id}
              data-testid="reader-chapter"
              className="flex flex-wrap items-center gap-3 rounded-[20px] border border-card-border bg-surface-container-lowest p-4"
            >
              <span
                aria-hidden="true"
                className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-surface-container-high font-bold"
              >
                {c.number}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <a
                  href={href}
                  onClick={(e) => inPlace(e, () => onOpen(c.id))}
                  className="break-words text-[17px] font-bold"
                >
                  {c.number}. {c.title}
                </a>
                <span className="text-[15px] text-on-surface-variant">
                  {chapterPagesText(c, whole, pageOffset)}
                  {diagrams.has(c.id) ? ' · Concept diagram' : ''}
                </span>
              </div>
              <a
                href={href}
                onClick={(e) => inPlace(e, () => onOpen(c.id))}
                aria-label={`Open chapter ${c.number}, ${c.title}`}
                className={buttonClasses({ variant: 'secondary' })}
              >
                Open chapter
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
