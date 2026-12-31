'use client';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openPdf } from '@/lib/pdfClient';
import { fetchInPieces } from '@/lib/uploadClient';
import { ChapterList } from './ChapterList';
import { ChapterViews, type ReaderView } from './ChapterViews';

export interface ReaderChapter {
  id: string;
  number: number;
  title: string;
  firstPage: number | null;
  lastPage: number | null;
  files: Array<{ id: string; mediaType: string }>;
}

interface Props {
  bookId: string;
  title: string;
  /** Complete book: its one PDF. */
  fileId: string | null;
  pageOffset: number | null;
  chapters: ReaderChapter[];
  /** Chapters with a Concept diagram published to this viewer (chaptersWithDiagrams, RD-1). */
  diagramChapterIds: string[];
  initialChapter: string | null;
  initialView: ReaderView;
  /** The address named a chapter this viewer can't open (unknown or archived). */
  chapterMissing: boolean;
}

export type Source =
  | { kind: 'pdf'; fileId: string; from: number; to: number | null }
  | { kind: 'photos'; files: string[] }
  | { kind: 'none' };

export function sourceFor(fileId: string | null, chapter: ReaderChapter | null): Source {
  if (fileId) return { kind: 'pdf', fileId, from: chapter?.firstPage ?? 1, to: chapter?.lastPage ?? null };
  if (!chapter || !chapter.files.length) return { kind: 'none' };
  const pdf = chapter.files.find((f) => f.mediaType === 'application/pdf');
  if (pdf) return { kind: 'pdf', fileId: pdf.id, from: 1, to: null };
  return { kind: 'photos', files: chapter.files.map((f) => f.id) };
}

/** The book page's address for a chapter and view (S0-D1: the existing `?chapter=` form). */
export function readerHref(bookId: string, chapterId: string | null, view: ReaderView): string {
  const q = new URLSearchParams();
  if (chapterId) q.set('chapter', chapterId);
  if (view === 'original') q.set('view', 'original');
  const s = q.toString();
  return `/books/${bookId}${s ? `?${s}` : ''}`;
}

/**
 * Files opened in this tab, kept in memory only (W-6) so that switching views or chapters of the
 * same file downloads nothing more (S0-4). Nothing is written to the browser's lasting storage.
 */
export interface FileMemory {
  pdf: (fileId: string) => Promise<PDFDocumentProxy>;
  bytes: (fileId: string) => Promise<ArrayBuffer>;
}

function useFileMemory(): FileMemory {
  const pdfs = useRef(new Map<string, Promise<PDFDocumentProxy>>());
  const raw = useRef(new Map<string, Promise<ArrayBuffer>>());
  const bytes = useCallback((fileId: string) => {
    let p = raw.current.get(fileId);
    if (!p) {
      p = fetchInPieces(fileId);
      raw.current.set(fileId, p);
      // A failed fetch is forgotten, so Try again fetches afresh.
      p.catch(() => raw.current.delete(fileId));
    }
    return p;
  }, []);
  const pdf = useCallback(
    (fileId: string) => {
      let p = pdfs.current.get(fileId);
      if (!p) {
        p = bytes(fileId).then((b) => openPdf(b));
        pdfs.current.set(fileId, p);
        p.catch(() => pdfs.current.delete(fileId));
      }
      return p;
    },
    [bytes],
  );
  useEffect(() => {
    const open = pdfs.current;
    const kept = raw.current;
    return () => {
      for (const p of open.values()) void p.then((d) => d.loadingTask.destroy()).catch(() => {});
      open.clear();
      kept.clear();
    };
  }, []);
  return useMemo(() => ({ pdf, bytes }), [pdf, bytes]);
}

/**
 * The book reader (CR-17 PR B1; RD-1D Stage 0). The book page lists the chapters (S0-D2); a
 * chapter opens on Read full chapter, every page in one column, with Original PDF (or Original
 * pages) as a separate page-by-page view. The address keeps the existing form, `?chapter=` and
 * `&view=original`, and changes without reloading, so Back works. No download here (OC-41(5)).
 */
export function BookReader({
  bookId,
  title,
  fileId,
  pageOffset,
  chapters,
  diagramChapterIds,
  initialChapter,
  initialView,
  chapterMissing,
}: Props) {
  const memory = useFileMemory();
  const known = (id: string | null) => (id && chapters.some((c) => c.id === id) ? id : null);
  const [place, setPlace] = useState<{ chapterId: string | null; view: ReaderView; missing: boolean }>({
    chapterId: known(initialChapter),
    view: initialView,
    missing: chapterMissing,
  });

  useEffect(() => {
    const onPop = () => {
      const q = new URLSearchParams(window.location.search);
      const asked = q.get('chapter');
      const id = asked && chapters.some((c) => c.id === asked) ? asked : null;
      setPlace({ chapterId: id, view: q.get('view') === 'original' ? 'original' : 'read', missing: !!asked && !id });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [chapters]);

  const go = useCallback(
    (chapterId: string | null, view: ReaderView) => {
      window.history.pushState(null, '', readerHref(bookId, chapterId, view));
      setPlace({ chapterId, view, missing: false });
      window.scrollTo({ top: 0, behavior: 'instant' });
      window.requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-chapter-heading]')?.focus({ preventScroll: true }),
      );
    },
    [bookId],
  );

  const diagrams = new Set(diagramChapterIds);
  if (chapters.length && !place.chapterId) {
    return (
      <ChapterList
        bookId={bookId}
        title={title}
        whole={!!fileId}
        pageOffset={pageOffset}
        chapters={chapters}
        diagrams={diagrams}
        missing={place.missing}
        onOpen={(id) => go(id, 'read')}
      />
    );
  }
  const chapter = chapters.find((c) => c.id === place.chapterId) ?? null;
  return (
    <ChapterViews
      bookId={bookId}
      title={title}
      fileId={fileId}
      pageOffset={pageOffset}
      chapters={chapters}
      chapter={chapter}
      view={place.view}
      hasDiagram={!!chapter && diagrams.has(chapter.id)}
      memory={memory}
      go={go}
    />
  );
}
