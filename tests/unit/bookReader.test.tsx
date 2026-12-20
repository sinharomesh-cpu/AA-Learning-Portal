import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * RD-1D Stage 0 reader (component checks, pdf.js replaced by a test double): the chapter list,
 * Read full chapter without page-by-page controls, Original PDF and Original pages, the Concept
 * diagram link, no future learning tools, the failure message, and one download per file.
 */

const pdf = vi.hoisted(() => ({
  openPdf: vi.fn(),
  drawPage: vi.fn(),
}));
vi.mock('@/lib/pdfClient', () => pdf);
const upload = vi.hoisted(() => ({ fetchInPieces: vi.fn() }));
vi.mock('@/lib/uploadClient', () => upload);

import { BookReader, readerHref, type ReaderChapter } from '@/components/books/BookReader';

const fakeDoc = (numPages: number) => ({
  numPages,
  getPage: vi.fn(async () => ({ getViewport: () => ({ width: 600, height: 800 }) })),
  loadingTask: { destroy: vi.fn(async () => {}) },
});

const BOOK = 'b0000000-0000-4000-8000-000000000001';
const ch = (n: number, first: number | null, last: number | null, files: ReaderChapter['files'] = []) => ({
  id: `c000000${n}-0000-4000-8000-000000000000`,
  number: n,
  title: `Sample chapter ${n}`,
  firstPage: first,
  lastPage: last,
  files,
});
const split = [ch(1, 3, 8), ch(2, 9, 9)];

function renderReader(over: Partial<Parameters<typeof BookReader>[0]> = {}) {
  return render(
    <BookReader
      bookId={BOOK}
      title="Science sample book"
      fileId="f0000000-0000-4000-8000-000000000001"
      pageOffset={2}
      chapters={split}
      diagramChapterIds={[]}
      initialChapter={null}
      initialView="read"
      chapterMissing={false}
      {...over}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  pdf.drawPage.mockResolvedValue(() => {});
  pdf.openPdf.mockResolvedValue(fakeDoc(9));
  upload.fetchInPieces.mockResolvedValue(new ArrayBuffer(8));
  window.history.replaceState(null, '', `/books/${BOOK}`);
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});

describe('book page (S0-1, S0-D2)', () => {
  it('lists the chapters first, each opening the existing ?chapter= address', () => {
    renderReader();
    expect(screen.getByRole('heading', { name: 'Chapters' })).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Chapters of Science sample book' });
    expect(within(list).getAllByTestId('reader-chapter')).toHaveLength(2);
    expect(within(list).getByText('Book pages 2–7 · 6 pages')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open chapter 1, Sample chapter 1' })).toHaveAttribute(
      'href',
      `/books/${BOOK}?chapter=${split[0]!.id}`,
    );
    // Nothing is fetched until a chapter is opened.
    expect(upload.fetchInPieces).not.toHaveBeenCalled();
  });

  it('says when the named chapter is not available', () => {
    renderReader({ chapterMissing: true });
    expect(screen.getByRole('status')).toHaveTextContent('That chapter isn’t available.');
  });

  it('opens a book used whole straight on its pages', async () => {
    renderReader({ chapters: [] });
    expect(await screen.findByRole('link', { name: 'Read full book', current: 'page' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByTestId('reader-page').length).toBeGreaterThan(0));
  });

  it('builds addresses in the existing form (S0-D1)', () => {
    expect(readerHref(BOOK, null, 'read')).toBe(`/books/${BOOK}`);
    expect(readerHref(BOOK, 'x', 'read')).toBe(`/books/${BOOK}?chapter=x`);
    expect(readerHref(BOOK, 'x', 'original')).toBe(`/books/${BOOK}?chapter=x&view=original`);
  });
});

describe('Read full chapter (RC-1, RC-2, S0-2, S0-T02)', () => {
  it('shows every page of the chapter in order with passive markers and no page-by-page controls', async () => {
    renderReader({ initialChapter: split[0]!.id });
    expect(screen.getByRole('heading', { name: 'Chapter 1: Sample chapter 1' })).toBeInTheDocument();
    const figures = await screen.findAllByRole('figure');
    expect(figures.map((f) => f.getAttribute('aria-label'))).toEqual([
      'PDF page 3, book page 2',
      'PDF page 4, book page 3',
      'PDF page 5, book page 4',
      'PDF page 6, book page 5',
      'PDF page 7, book page 6',
      'PDF page 8, book page 7',
    ]);
    expect(screen.getByText('PDF page 3 · book page 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Previous|Next/ })).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByText(/Go to page/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeInTheDocument();
    expect(screen.getByText('End of chapter 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to top' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Next: 2. Sample chapter 2' })).toBeInTheDocument();
    await waitFor(() => expect(pdf.drawPage).toHaveBeenCalled());
    expect(new Set(pdf.drawPage.mock.calls.map((c) => c[1]))).toEqual(new Set([3, 4, 5, 6, 7, 8]));
  });

  it('uses a navigation of links, not ARIA tabs, for the views (S0-10)', () => {
    renderReader({ initialChapter: split[0]!.id });
    const views = screen.getByRole('navigation', { name: 'Chapter views' });
    expect(within(views).getByRole('link', { name: 'Read full chapter' })).toHaveAttribute('aria-current', 'page');
    expect(within(views).getByRole('link', { name: 'Original PDF' })).toHaveAttribute(
      'href',
      `/books/${BOOK}?chapter=${split[0]!.id}&view=original`,
    );
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
  });
});

describe('Original PDF (RC-6, S0-4, S0-T06)', () => {
  it('works page by page and switching views downloads nothing more', async () => {
    const user = userEvent.setup();
    renderReader({ initialChapter: split[0]!.id });
    await screen.findAllByRole('figure');
    expect(upload.fetchInPieces).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('link', { name: 'Original PDF' }));
    expect(window.location.search).toBe(`?chapter=${split[0]!.id}&view=original`);
    expect(await screen.findByText('PDF page 3 · book page 2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next ›' }));
    expect(screen.getByText('PDF page 4 · book page 3')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Read full chapter' }));
    await screen.findAllByRole('figure');
    await user.click(screen.getAllByRole('link', { name: /Sample chapter 2/ })[0]!);
    expect(await screen.findByRole('heading', { name: 'Chapter 2: Sample chapter 2' })).toBeInTheDocument();
    expect(upload.fetchInPieces).toHaveBeenCalledTimes(1);
    expect(pdf.openPdf).toHaveBeenCalledTimes(1);
  });

  it('follows the browser Back button', async () => {
    const user = userEvent.setup();
    renderReader({ initialChapter: split[0]!.id });
    await user.click(screen.getByRole('link', { name: 'Original PDF' }));
    act(() => {
      window.history.replaceState(null, '', `/books/${BOOK}?chapter=${split[0]!.id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.getByRole('link', { name: 'Read full chapter' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('photo chapters (RC-7, S0-T07)', () => {
  const photos = [
    ch(
      1,
      null,
      null,
      [1, 2, 3, 4, 5].map((i) => ({ id: `p000000${i}-0000-4000-8000-000000000000`, mediaType: 'image/jpeg' })),
    ),
  ];
  it('reads continuously, with Original pages page by page', async () => {
    const user = userEvent.setup();
    URL.createObjectURL = vi.fn(() => 'blob:sample');
    URL.revokeObjectURL = vi.fn();
    renderReader({ fileId: null, pageOffset: null, chapters: photos, initialChapter: photos[0]!.id });
    const figures = await screen.findAllByRole('figure');
    expect(figures.map((f) => f.getAttribute('aria-label'))).toEqual([
      'Page 1 of 5',
      'Page 2 of 5',
      'Page 3 of 5',
      'Page 4 of 5',
      'Page 5 of 5',
    ]);
    expect(screen.queryByRole('button', { name: 'Next ›' })).toBeNull();
    await user.click(screen.getByRole('link', { name: 'Original pages' }));
    expect(await screen.findByRole('img', { name: 'Page 1' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next ›' }));
    expect(await screen.findByRole('img', { name: 'Page 2' })).toBeInTheDocument();
  });
});

describe('Concept diagram link (S0-5) and no future tools (S0-6, S0-T14)', () => {
  it('appears only for a chapter with a diagram for this viewer, opening the RD-1 page', () => {
    const { unmount } = renderReader({ initialChapter: split[0]!.id, diagramChapterIds: [split[0]!.id] });
    expect(screen.getByRole('link', { name: 'Concept diagram' })).toHaveAttribute(
      'href',
      `/books/${BOOK}/diagram?chapter=${split[0]!.id}`,
    );
    unmount();
    renderReader({ initialChapter: split[1]!.id, diagramChapterIds: [split[0]!.id] });
    expect(screen.queryByRole('link', { name: 'Concept diagram' })).toBeNull();
  });

  it('stays available for a chapter that has no pages (BA finding 1)', () => {
    const empty = [ch(1, null, null, []), ch(2, null, null, [])];
    const { unmount } = renderReader({
      fileId: null,
      pageOffset: null,
      chapters: empty,
      initialChapter: empty[0]!.id,
      diagramChapterIds: [empty[0]!.id],
    });
    expect(screen.getByText('This chapter has no pages yet.')).toBeInTheDocument();
    const views = screen.getByRole('navigation', { name: 'Chapter views' });
    expect(within(views).getByRole('link', { name: 'Concept diagram' })).toHaveAttribute(
      'href',
      `/books/${BOOK}/diagram?chapter=${empty[0]!.id}`,
    );
    // No reading views to switch between when there are no pages.
    expect(within(views).getAllByRole('link')).toHaveLength(1);
    unmount();
    // Without a diagram, a chapter with no pages shows no view switch at all.
    renderReader({
      fileId: null,
      pageOffset: null,
      chapters: empty,
      initialChapter: empty[1]!.id,
      diagramChapterIds: [empty[0]!.id],
    });
    expect(screen.queryByRole('navigation', { name: 'Chapter views' })).toBeNull();
  });

  it('shows no Summary, Vocabulary, Flashcards or Quiz anywhere', async () => {
    const { container, unmount } = renderReader();
    expect(container.textContent).not.toMatch(/Summary|Vocabulary|Flashcards|Quiz/);
    unmount();
    const again = renderReader({ initialChapter: split[0]!.id, diagramChapterIds: [split[0]!.id] });
    await screen.findAllByRole('figure');
    expect(again.container.textContent).not.toMatch(/Summary|Vocabulary|Flashcards|Quiz/);
  });
});

describe('opening fails (S0-11, S0-T15)', () => {
  it('shows the existing message, and Try again fetches afresh', async () => {
    const user = userEvent.setup();
    upload.fetchInPieces.mockRejectedValueOnce(new Error('network'));
    renderReader({ initialChapter: split[0]!.id });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This book could not be opened. Check your connection and try again.',
    );
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByRole('figure')).toHaveLength(6);
    expect(upload.fetchInPieces).toHaveBeenCalledTimes(2);
  });
});

describe('nothing kept in lasting browser storage (RC-8, W-6)', () => {
  it('writes nothing to localStorage or sessionStorage while reading', async () => {
    localStorage.clear();
    sessionStorage.clear();
    const user = userEvent.setup();
    renderReader({ initialChapter: split[0]!.id });
    await screen.findAllByRole('figure');
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    await user.click(screen.getByRole('link', { name: 'Original PDF' }));
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
