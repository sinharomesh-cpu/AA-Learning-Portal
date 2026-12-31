'use client';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useState } from 'react';
import { buttonClasses } from '@/components/Button';
import { cx } from '@/lib/cx';
import { type FileMemory, type ReaderChapter, readerHref, sourceFor } from './BookReader';
import { inPlace } from './ChapterList';
import { ContinuousPdf, ContinuousPhotos } from './ContinuousPages';
import { PdfPages, PhotoPages, Problem } from './OriginalPages';

/** S0-D1: `read` is the chapter page itself; `original` is `&view=original`. */
export type ReaderView = 'read' | 'original';

/** Opens the chapter's PDF from the reader's memory (fetched once per file, S0-4). */
function useDoc(memory: FileMemory, fileId: string | null) {
  const [state, setState] = useState<{ fileId: string | null; doc: PDFDocumentProxy | null; failed: boolean }>({
    fileId: null,
    doc: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!fileId) return;
    let live = true;
    memory
      .pdf(fileId)
      .then((doc) => {
        if (live) setState({ fileId, doc, failed: false });
      })
      .catch(() => {
        if (live) setState({ fileId, doc: null, failed: true });
      });
    return () => {
      live = false;
    };
  }, [memory, fileId, attempt]);
  const current = state.fileId === fileId ? state : { doc: null, failed: false };
  return {
    doc: current.doc,
    failed: current.failed,
    retry: () => {
      setState({ fileId: null, doc: null, failed: false });
      setAttempt((a) => a + 1);
    },
  };
}

function ChapterLinks({
  bookId,
  chapters,
  current,
  view,
  go,
}: {
  bookId: string;
  chapters: ReaderChapter[];
  current: string;
  view: ReaderView;
  go: (chapterId: string | null, view: ReaderView) => void;
}) {
  return (
    <ol className="m-0 flex list-none flex-col gap-1 p-0">
      {chapters.map((c) => (
        <li key={c.id}>
          <a
            href={readerHref(bookId, c.id, view)}
            onClick={(e) => inPlace(e, () => go(c.id, view))}
            aria-current={c.id === current ? 'page' : undefined}
            className={cx(
              'flex min-h-12 w-full items-center gap-2 rounded-[14px] px-3 text-left text-[15px] no-underline',
              c.id === current ? 'bg-primary text-on-primary' : 'text-on-surface hover:bg-surface-container-low',
            )}
          >
            <span className="w-8 flex-none font-bold">{c.number}</span>
            <span className="min-w-0 break-words">{c.title}</span>
          </a>
        </li>
      ))}
    </ol>
  );
}

const VIEW_LINK =
  'inline-flex min-h-11 items-center rounded-full px-4 text-[15px] font-bold no-underline focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-primary';

/**
 * RD-1D Stage 0: the chapter page. Read full chapter is the default view; Original PDF (or
 * Original pages for a photo chapter) is a separate page-by-page view. The view switch is a
 * navigation of links with aria-current, not ARIA tabs. The Concept diagram link appears only when
 * a diagram is published to this viewer, and opens the existing RD-1 page unchanged. It does not
 * depend on the chapter having pages: a chapter whose files were removed keeps its diagram link.
 */
export function ChapterViews({
  bookId,
  title,
  fileId,
  pageOffset,
  chapters,
  chapter,
  view,
  hasDiagram,
  memory,
  go,
}: {
  bookId: string;
  title: string;
  fileId: string | null;
  pageOffset: number | null;
  chapters: ReaderChapter[];
  /** Null for a book used whole, with no chapters. */
  chapter: ReaderChapter | null;
  view: ReaderView;
  hasDiagram: boolean;
  memory: FileMemory;
  go: (chapterId: string | null, view: ReaderView) => void;
}) {
  const source = sourceFor(fileId, chapter);
  const { doc, failed, retry } = useDoc(memory, source.kind === 'pdf' ? source.fileId : null);
  const offset = fileId ? pageOffset : null;
  const chapterId = chapter?.id ?? null;
  const index = chapter ? chapters.findIndex((c) => c.id === chapter.id) : -1;
  const next = index >= 0 ? chapters[index + 1] : undefined;
  const heading = chapter ? `Chapter ${chapter.number}: ${chapter.title}` : title;
  const readLabel = chapter ? 'Read full chapter' : 'Read full book';
  const originalLabel = source.kind === 'photos' ? 'Original pages' : 'Original PDF';
  const nextLink = next ? (
    <a
      href={readerHref(bookId, next.id, 'read')}
      onClick={(e) => inPlace(e, () => go(next.id, 'read'))}
      className={buttonClasses({ variant: 'primary' })}
    >
      Next: {next.number}. {next.title}
    </a>
  ) : null;
  const endLabel = chapter ? `End of chapter ${chapter.number}` : 'End of the book';

  let body: React.ReactNode;
  if (source.kind === 'none') {
    body = <p className="m-0">This chapter has no pages yet.</p>;
  } else if (source.kind === 'photos') {
    body =
      view === 'original' ? (
        <PhotoPages key={source.files.join(',')} files={source.files} load={memory.bytes} />
      ) : (
        <ContinuousPhotos
          key={source.files.join(',')}
          files={source.files}
          load={memory.bytes}
          endLabel={endLabel}
          next={nextLink}
        />
      );
  } else if (failed) {
    body = <Problem onRetry={retry} />;
  } else if (!doc) {
    body = <p aria-live="polite">Opening the book…</p>;
  } else {
    const from = Math.min(Math.max(source.from, 1), doc.numPages);
    const to = Math.min(source.to ?? doc.numPages, doc.numPages);
    body =
      view === 'original' ? (
        <PdfPages key={`${chapterId}`} doc={doc} from={from} to={to} pageOffset={offset} />
      ) : (
        <ContinuousPdf
          key={`${chapterId}`}
          doc={doc}
          from={from}
          to={to}
          pageOffset={offset}
          endLabel={endLabel}
          next={nextLink}
        />
      );
  }

  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
      {chapter && chapters.length > 1 ? (
        <nav aria-label={`Chapters of ${title}`} className="hidden lg:block lg:w-[280px] lg:flex-none">
          <ChapterLinks bookId={bookId} chapters={chapters} current={chapter.id} view={view} go={go} />
        </nav>
      ) : null}
      <section aria-labelledby="chapter-h" className="flex min-w-0 flex-1 flex-col gap-3">
        {chapter ? (
          <a
            href={readerHref(bookId, null, 'read')}
            onClick={(e) => inPlace(e, () => go(null, 'read'))}
            className="self-start font-bold"
          >
            ‹ All chapters
          </a>
        ) : null}
        <h2 id="chapter-h" data-chapter-heading tabIndex={-1} className="m-0 text-[20px] font-bold leading-7">
          {heading}
        </h2>
        {chapter && chapters.length > 1 ? (
          <details className="rounded-[16px] border border-card-border lg:hidden">
            <summary className="flex min-h-12 cursor-pointer items-center px-4 text-[15px] font-bold">
              Chapter {index + 1} of {chapters.length} · {chapter.title}
            </summary>
            <nav aria-label={`Chapters of ${title}`} className="p-2">
              <ChapterLinks bookId={bookId} chapters={chapters} current={chapter.id} view={view} go={go} />
            </nav>
          </details>
        ) : null}
        {source.kind !== 'none' || (hasDiagram && chapter) ? (
          <nav
            aria-label="Chapter views"
            className="flex flex-wrap items-center gap-1 self-start rounded-[24px] bg-surface-container p-1"
          >
            {(source.kind === 'none'
              ? []
              : ([
                  ['read', readLabel],
                  ['original', originalLabel],
                ] as const)
            ).map(([v, label]) => (
              <a
                key={v}
                href={readerHref(bookId, chapterId, v)}
                onClick={(e) => inPlace(e, () => go(chapterId, v))}
                aria-current={view === v ? 'page' : undefined}
                className={cx(VIEW_LINK, view === v ? 'bg-primary text-on-primary' : 'text-on-surface')}
              >
                {label}
              </a>
            ))}
            {hasDiagram && chapter ? (
              <a href={`/books/${bookId}/diagram?chapter=${chapter.id}`} className={cx(VIEW_LINK, 'text-on-surface')}>
                Concept diagram
              </a>
            ) : null}
          </nav>
        ) : null}
        {body}
      </section>
    </div>
  );
}
