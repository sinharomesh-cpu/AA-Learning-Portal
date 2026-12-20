import { describe, expect, it } from 'vitest';
import {
  MAX_DRAWN,
  type PageBox,
  anchorFor,
  bookPageOf,
  pageAt,
  pageLabel,
  pageMarker,
  pagesToDraw,
  rangeText,
  readingText,
  scrollFor,
} from '@/lib/pageWindow';

/** A column of `n` pages, each `h` px tall with a 16 px gap, starting at `top`. */
const column = (n: number, h = 1000, top = 200): PageBox[] =>
  Array.from({ length: n }, (_, i) => ({ top: top + i * (h + 16), height: h }));

describe('RD-1D Stage 0 page window (S0-T08, S0-3)', () => {
  it('draws only the pages near the screen', () => {
    const boxes = column(60);
    // Looking at the top of the chapter on an 800 px phone screen.
    expect(pagesToDraw(boxes, 0, 800)).toEqual([0, 1]);
    // In the middle: the page on screen plus one screen above and below.
    const mid = boxes[30]!.top;
    const drawn = pagesToDraw(boxes, mid, 800);
    expect(drawn).toContain(30);
    expect(drawn.every((i) => i >= 28 && i <= 32)).toBe(true);
  });

  it('never draws more than 12 pages, keeping those closest to the page being read', () => {
    const boxes = column(60, 50); // very short pages: many fit on one screen
    for (const top of [0, 500, 1500, 2900]) {
      const drawn = pagesToDraw(boxes, top, 900);
      expect(drawn.length).toBeLessThanOrEqual(MAX_DRAWN);
      expect(drawn).toContain(pageAt(boxes, top, 900));
      expect([...drawn].sort((a, b) => a - b)).toEqual(drawn);
    }
    expect(MAX_DRAWN).toBe(12);
  });

  it('handles an empty chapter and a zero limit', () => {
    expect(pagesToDraw([], 0, 800)).toEqual([]);
    expect(pagesToDraw(column(3), 0, 800, 0)).toEqual([]);
    expect(pageAt([], 0, 800)).toBe(0);
  });

  it('finds the page under the reading line', () => {
    const boxes = column(5);
    expect(pageAt(boxes, 0, 800)).toBe(0);
    expect(pageAt(boxes, boxes[3]!.top, 800)).toBe(3);
    expect(pageAt(boxes, 100_000, 800)).toBe(4);
  });
});

describe('page markers (S0-T09, S0-2)', () => {
  it('shows the book page only when the book has a page offset', () => {
    expect(pageMarker(3, 2)).toBe('PDF page 3 · book page 2');
    expect(pageMarker(3, null)).toBe('PDF page 3');
    // Pages before book page 1 (a cover) have no book page number.
    expect(pageMarker(1, 2)).toBe('PDF page 1');
    expect(bookPageOf(1, 2)).toBeNull();
    expect(bookPageOf(10, 2)).toBe(9);
  });

  it('gives screen readers the page number and label (S0-10)', () => {
    expect(pageLabel(4, 2)).toBe('PDF page 4, book page 3');
    expect(pageLabel(4, null)).toBe('PDF page 4');
  });

  it('states the range and the reading position', () => {
    expect(rangeText(3, 8, 2)).toBe('book pages 2–7');
    expect(rangeText(3, 8, null)).toBe('pages 3–8');
    expect(rangeText(5, 5, null)).toBe('page 5');
    expect(readingText(3, 3, 8, 2)).toBe('Reading book page 2 of pages 2–7');
    expect(readingText(5, 3, 8, null)).toBe('Reading page 3 of 6');
  });
});

describe('zoom keeps the reader on the same page (S0-T05, RC-5)', () => {
  it('puts the same spot of the same page back under the reading line after a re-layout', () => {
    const before = column(9, 1000);
    const viewTop = before[3]!.top + 300; // reading page 4, part way down
    const a = anchorFor(before, viewTop, 800);
    expect(a.index).toBe(3);
    const after = column(9, 1500); // zoomed in: every page taller
    const top = scrollFor(after, a, 800);
    expect(pageAt(after, top, 800)).toBe(3);
    const back = anchorFor(after, top, 800);
    expect(back.index).toBe(3);
    expect(Math.abs(back.fraction - a.fraction)).toBeLessThan(0.001);
  });
});
