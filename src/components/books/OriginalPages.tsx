'use client';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { INPUT_FIT } from '@/components/ui/styles';
import { cx } from '@/lib/cx';
import { drawPage } from '@/lib/pdfClient';

/**
 * The page-by-page views (CR-17 PR B1), kept for Original PDF and Original pages (RD-1D Stage 0,
 * RC-6 and RC-7). The opened file comes from the reader's in-memory store (FileMemory).
 */

export function Pager({
  page,
  first,
  last,
  onPage,
  extra,
}: {
  page: number;
  first: number;
  last: number;
  onPage: (n: number) => void;
  extra?: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" inactive={page <= first} onClick={() => page > first && onPage(page - 1)}>
        ‹ Previous
      </Button>
      <label htmlFor={id} className="text-[15px]">
        Page
      </label>
      <input
        id={id}
        type="number"
        min={1}
        max={last - first + 1}
        value={page - first + 1}
        onChange={(e) => onPage(Math.max(first, Math.min(last, first + (Number(e.target.value) || 1) - 1)))}
        className={cx(INPUT_FIT, 'min-h-11 w-20')}
      />
      <span className="text-[15px]">of {last - first + 1}</span>
      <Button variant="secondary" inactive={page >= last} onClick={() => page < last && onPage(page + 1)}>
        Next ›
      </Button>
      {extra}
    </div>
  );
}

export function Problem({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-[16px] border border-error-border bg-error-container p-4 text-on-error-container"
    >
      <p className="m-0">This book could not be opened. Check your connection and try again.</p>
      <Button variant="secondary" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** Original PDF (RC-6): page by page, with Previous, Next, the page box and zoom, as before. */
export function PdfPages({
  doc,
  from,
  to,
  pageOffset,
}: {
  doc: PDFDocumentProxy;
  from: number;
  to: number | null;
  pageOffset: number | null;
}) {
  const [view, setView] = useState({ from, page: from });
  const page = view.from === from ? view.page : from;
  const setPage = (n: number) => setView({ from, page: n });
  const [zoom, setZoom] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!canvas.current || !box.current) return;
    let cancel: (() => void) | null = null;
    const width = Math.min(box.current.clientWidth || 900, 900);
    drawPage(doc, page, canvas.current, width, zoom)
      .then((c) => {
        cancel = c;
      })
      .catch(() => {});
    return () => cancel?.();
  }, [doc, page, zoom]);

  const last = Math.min(to ?? doc.numPages, doc.numPages);
  const printed = pageOffset ? page - pageOffset + 1 : null;
  return (
    <div className="flex flex-col gap-3">
      <Pager
        page={page}
        first={from}
        last={last}
        onPage={setPage}
        extra={
          <span className="flex items-center gap-1">
            <Button variant="secondary" onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))} aria-label="Zoom out">
              −
            </Button>
            <Button variant="secondary" onClick={() => setZoom((z) => Math.min(3, z + 0.25))} aria-label="Zoom in">
              +
            </Button>
          </span>
        }
      />
      <p className="m-0 text-sm text-on-surface-variant" aria-live="polite">
        PDF page {page}
        {printed && printed >= 1 ? ` · book page ${printed}` : ''}
      </p>
      <div
        ref={box}
        role="region"
        aria-label={`Page ${page}, scrollable`}
        tabIndex={0}
        className="overflow-auto rounded-[16px] border border-card-border bg-surface-container-low p-2 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-primary"
      >
        <canvas
          ref={canvas}
          data-testid="book-page"
          aria-label={printed && printed >= 1 ? `PDF page ${page}, book page ${printed}` : `PDF page ${page}`}
        />
      </div>
    </div>
  );
}

/** Original pages for a photo chapter (RC-7): page by page, as before. */
export function PhotoPages({ files, load }: { files: string[]; load: (fileId: string) => Promise<ArrayBuffer> }) {
  const [page, setPage] = useState(1);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const fileId = files[page - 1]!;

  // Only the page being read is fetched (B-7: page by page).
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    load(fileId)
      .then((bytes) => {
        made = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
        if (live) setUrl(made);
        else URL.revokeObjectURL(made);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [fileId, attempt, load]);

  if (failed) {
    return (
      <Problem
        onRetry={() => {
          setFailed(false);
          setAttempt((a) => a + 1);
        }}
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Pager
        page={page}
        first={1}
        last={files.length}
        onPage={(n) => {
          setUrl(null);
          setPage(n);
        }}
      />
      <div
        role="region"
        aria-label={`Page ${page}, scrollable`}
        tabIndex={0}
        className="overflow-auto rounded-[16px] border border-card-border bg-surface-container-low p-2 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-primary"
      >
        {url ? (
          // eslint-disable-next-line @next/next/no-img-element -- a private page held in memory, not an optimisable image
          <img src={url} alt={`Page ${page}`} data-testid="book-photo" className="h-auto max-w-full" />
        ) : (
          <p aria-live="polite">Opening page {page}…</p>
        )}
      </div>
    </div>
  );
}
