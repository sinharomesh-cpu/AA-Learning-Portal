'use client';

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import {
  type Anchor,
  type PageBox,
  anchorFor,
  pageAt,
  pageLabel,
  pageMarker,
  pagesToDraw,
  readingText,
  scrollFor,
} from '@/lib/pageWindow';
import { drawPage } from '@/lib/pdfClient';

/** The widest a page is drawn at 100% zoom, in CSS pixels (as the page-by-page view). */
const MAX_WIDTH = 900;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.25;
/** Photo pages sit in an A4-shaped box, so the column never moves while a photo arrives. */
const PHOTO_RATIO = 297 / 210;

/**
 * The column's width at 100%: the space it has, up to MAX_WIDTH. Measured, so a phone gets
 * pages that fit its screen without sideways scrolling (RC-4).
 */
function useColumnWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.min(el.clientWidth || MAX_WIDTH, MAX_WIDTH));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

interface WindowState {
  drawn: number[];
  reading: number;
}

/**
 * Keeps track of which pages are near the screen (S0-3) and which one is being read, from the
 * window's own scrolling: the chapter scrolls with the page, as any web page does.
 */
function usePageWindow(count: number, layoutKey: string) {
  const holders = useRef<Array<HTMLElement | null>>([]);
  const [state, setState] = useState<WindowState>({ drawn: [], reading: 0 });

  const measure = useCallback((): PageBox[] => {
    const out: PageBox[] = [];
    for (let i = 0; i < count; i++) {
      const el = holders.current[i];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      out.push({ top: r.top + window.scrollY, height: r.height });
    }
    return out;
  }, [count]);

  const update = useCallback(() => {
    const boxes = measure();
    const drawn = pagesToDraw(boxes, window.scrollY, window.innerHeight);
    const reading = pageAt(boxes, window.scrollY, window.innerHeight);
    setState((s) =>
      s.reading === reading && s.drawn.length === drawn.length && s.drawn.every((d, i) => d === drawn[i])
        ? s
        : { drawn, reading },
    );
  }, [measure]);

  useEffect(() => {
    let frame = 0;
    const onMove = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    // The first look waits for the next frame, when the page boxes have their sizes.
    onMove();
    window.addEventListener('scroll', onMove, { passive: true });
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove);
      window.removeEventListener('resize', onMove);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [update, layoutKey]);

  return { holders, measure, update, ...state };
}

/** Zoom that keeps the reader on the same spot of the same page (RC-5). */
function useAnchoredZoom(measure: () => PageBox[], update: () => void) {
  const [zoom, setZoomState] = useState(1);
  const anchor = useRef<Anchor | null>(null);
  const setZoom = (next: number) => {
    const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 100) / 100));
    if (z === zoom) return;
    anchor.current = anchorFor(measure(), window.scrollY, window.innerHeight);
    setZoomState(z);
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    if (!a) return;
    anchor.current = null;
    window.scrollTo({ top: scrollFor(measure(), a, window.innerHeight), behavior: 'instant' });
    update();
  }, [zoom, measure, update]);
  return [zoom, setZoom] as const;
}

function Toolbar({ text, zoom, onZoom }: { text: string; zoom: number; onZoom: (z: number) => void }) {
  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-[16px] border border-card-border bg-surface-container-lowest px-3 py-2">
      <p className="m-0 text-[15px] text-on-surface-variant" data-testid="reading-position">
        {text}
      </p>
      <span className="flex items-center gap-1">
        <Button variant="secondary" onClick={() => onZoom(zoom - ZOOM_STEP)} aria-label="Zoom out">
          −
        </Button>
        <span className="min-w-[52px] text-center text-[15px]" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <Button variant="secondary" onClick={() => onZoom(zoom + ZOOM_STEP)} aria-label="Zoom in">
          +
        </Button>
      </span>
    </div>
  );
}

function EndOfChapter({ label, next }: { label: string; next?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-[16px] border border-card-border bg-surface-container-low p-4">
      <p className="m-0 font-bold">{label}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() => {
            window.scrollTo({ top: 0, behavior: 'instant' });
            document.querySelector<HTMLElement>('[data-chapter-heading]')?.focus();
          }}
        >
          Back to top
        </Button>
        {next}
      </div>
    </div>
  );
}

function PdfCanvas({ doc, n, width }: { doc: PDFDocumentProxy; n: number; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!canvas.current) return;
    let cancel: (() => void) | null = null;
    let gone = false;
    drawPage(doc, n, canvas.current, width, 1)
      .then((c) => {
        if (gone) c();
        else cancel = c;
      })
      .catch(() => {});
    return () => {
      gone = true;
      cancel?.();
    };
  }, [doc, n, width]);
  return <canvas ref={canvas} data-testid="reader-page" data-page={n} className="block" />;
}

/**
 * RD-1D Stage 0, Read full chapter for a PDF (RC-1 to RC-5): every page of the chapter in order
 * in one column, with passive page markers and no page-by-page controls. Each page's box is sized
 * from the PDF before anything is drawn, so pages drawing above or below never move the page
 * being read; at most MAX_DRAWN pages are drawn at once and the rest are released.
 */
export function ContinuousPdf({
  doc,
  from,
  to,
  pageOffset,
  endLabel,
  next,
}: {
  doc: PDFDocumentProxy;
  from: number;
  to: number;
  pageOffset: number | null;
  endLabel: string;
  next?: ReactNode;
}) {
  const [sizes, setSizes] = useState<Array<{ w: number; h: number }> | null>(null);
  const column = useRef<HTMLDivElement>(null);
  const base = useColumnWidth(column);
  const count = sizes?.length ?? 0;

  useEffect(() => {
    let live = true;
    (async () => {
      const out: Array<{ w: number; h: number }> = [];
      for (let n = from; n <= to; n++) {
        const v = (await doc.getPage(n)).getViewport({ scale: 1 });
        out.push({ w: v.width, h: v.height });
      }
      if (live) setSizes(out);
    })().catch(() => {
      if (live) setSizes([]);
    });
    return () => {
      live = false;
    };
  }, [doc, from, to]);

  const win = usePageWindow(count, `${base}`);
  const [zoom, setZoom] = useAnchoredZoom(win.measure, win.update);
  const width = Math.floor((base || MAX_WIDTH) * zoom);

  return (
    <div className="flex flex-col gap-3">
      <Toolbar
        text={count ? readingText(from + win.reading, from, to, pageOffset) : ' '}
        zoom={zoom}
        onZoom={setZoom}
      />
      <div ref={column} className="w-full">
        {!sizes ? (
          <p aria-live="polite">Opening the chapter…</p>
        ) : (
          <div className="overflow-x-auto">
            <div className="flex flex-col items-start gap-4" style={{ width }}>
              {sizes.map((s, i) => {
                const n = from + i;
                const height = Math.floor((width * s.h) / s.w);
                return (
                  <figure key={n} aria-label={pageLabel(n, pageOffset)} className="m-0 flex flex-col gap-1">
                    <figcaption className="text-sm text-on-surface-variant">{pageMarker(n, pageOffset)}</figcaption>
                    <div
                      ref={(el) => {
                        win.holders.current[i] = el;
                      }}
                      className="overflow-hidden rounded-[8px] border border-card-border bg-white"
                      style={{ width, height }}
                    >
                      {win.drawn.includes(i) ? <PdfCanvas doc={doc} n={n} width={width} /> : null}
                    </div>
                  </figure>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {sizes ? <EndOfChapter label={endLabel} next={next} /> : null}
    </div>
  );
}

function PhotoImage({
  fileId,
  load,
  alt,
}: {
  fileId: string;
  load: (fileId: string) => Promise<ArrayBuffer>;
  alt: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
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
  }, [fileId, load]);
  if (failed) return <p className="m-3">This page could not be opened.</p>;
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element -- a private page held in memory, not an optimisable image
  return <img src={url} alt={alt} data-testid="reader-photo" className="block h-full w-full object-contain" />;
}

/**
 * Read full chapter for a chapter of page photos (RC-7): the photos in order in one column, in
 * boxes of a fixed shape so the column never moves; only photos near the screen are held.
 */
export function ContinuousPhotos({
  files,
  load,
  endLabel,
  next,
}: {
  files: string[];
  load: (fileId: string) => Promise<ArrayBuffer>;
  endLabel: string;
  next?: ReactNode;
}) {
  const column = useRef<HTMLDivElement>(null);
  const base = useColumnWidth(column);
  const win = usePageWindow(files.length, `${base}`);
  const [zoom, setZoom] = useAnchoredZoom(win.measure, win.update);
  const width = Math.floor((base || MAX_WIDTH) * zoom);
  const height = Math.floor(width * PHOTO_RATIO);
  const total = files.length;
  return (
    <div className="flex flex-col gap-3">
      <Toolbar text={`Reading page ${win.reading + 1} of ${total}`} zoom={zoom} onZoom={setZoom} />
      <div ref={column} className="w-full overflow-x-auto">
        <div className="flex flex-col items-start gap-4" style={{ width }}>
          {files.map((id, i) => (
            <figure key={id} aria-label={`Page ${i + 1} of ${total}`} className="m-0 flex flex-col gap-1">
              <figcaption className="text-sm text-on-surface-variant">
                Page {i + 1} of {total}
              </figcaption>
              <div
                ref={(el) => {
                  win.holders.current[i] = el;
                }}
                className="overflow-hidden rounded-[8px] border border-card-border bg-white"
                style={{ width, height }}
              >
                {win.drawn.includes(i) ? <PhotoImage fileId={id} load={load} alt="" /> : null}
              </div>
            </figure>
          ))}
        </div>
      </div>
      <EndOfChapter label={endLabel} next={next} />
    </div>
  );
}
