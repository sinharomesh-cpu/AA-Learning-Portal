import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { expect, type Page, type Request, test } from '@playwright/test';
import { childSignIn, expectNoHorizontalScroll, noSeriousA11yIssues, signInAs } from './notificationHelpers';
import { type Sql, seedActiveLink, seedChild, seedDb, seedParent, seedTeacher } from './notificationSeed';

/**
 * RD-1D Stage 0 browser checks (S0-T01, T03 to T06, T10 to T13, T16, T17): continuous Read full
 * chapter, Original PDF, the chapter list, existing addresses, access, and the Concept diagram link.
 * Synthetic accounts and generated sample PDFs only (a coloured band and a number on each page).
 */
const sql = seedDb();
/** Set S0_SHOTS to a folder to keep screenshots for the release evidence. */
const shots = process.env.S0_SHOTS;
/**
 * Records a measured value as a test annotation and in the CI log ("S0-MEASURE"), so the
 * release evidence quotes what the browser actually measured, not only that the test passed.
 */
function measure(name: string, value: string | number) {
  const info = test.info();
  info.annotations.push({ type: 'S0-MEASURE', description: `${name} = ${value}` });
  process.stdout.write(`S0-MEASURE [${info.project.name}] ${name} = ${value}\n`);
}
async function shot(page: Page, name: string, fullPage = false) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage });
}

/** The band colour of PDF page n, as 0–255 RGB (distinct for every page up to 60). */
const band = (n: number): [number, number, number] => [((n * 37) % 200) + 30, ((n * 71) % 200) + 30, 128];

/** A small valid PDF of `pages` US-letter pages, each with its colour band and "Page n". */
function samplePdf(pages: number): Buffer {
  const objs: string[] = [];
  const kids: string[] = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let n = 1; n <= pages; n++) {
    const page = 2 + n * 2;
    const stream = `${band(n)
      .map((c) => (c / 255).toFixed(4))
      .join(' ')} rg 0 600 612 192 re f 0 0 0 rg BT /F1 64 Tf 200 300 Td (Page ${n}) Tj ET`;
    objs[page] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page + 1} 0 R >>`;
    objs[page + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    kids.push(`${page} 0 R`);
  }
  objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let out = `%PDF-1.4\n% synthetic sample ${randomUUID()}\n`;
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(out);
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

interface SeededBook {
  bookId: string;
  fileId: string;
  chapters: string[];
}

/** A published single-PDF book given to `childIds`, split into the given page ranges. */
async function seedBook(
  db: Sql,
  parentId: string,
  childIds: string[],
  opts: { title: string; pages: number; offset: number | null; chapters: Array<[string, number, number]> },
): Promise<SeededBook> {
  const pdf = samplePdf(opts.pages);
  const [f] = await db<{ id: string }[]>`
    INSERT INTO stored_files (owner_id, purpose, media_type, byte_size, sha256, file_name, body)
    VALUES (${parentId}, 'book', 'application/pdf', ${pdf.length}, ${createHash('sha256').update(pdf).digest()},
            'Sample book.pdf', ${pdf}) RETURNING id`;
  const split = opts.chapters.length ? 'chapters' : 'none';
  const [b] = await db<{ id: string }[]>`
    INSERT INTO books (owner_id, title, subject, form, split, method, file_id, page_count, page_offset)
    VALUES (${parentId}, ${opts.title}, 'science', 'single_pdf', ${split}, ${split === 'chapters' ? 'manual' : null},
            ${f!.id}, ${opts.pages}, ${opts.offset}) RETURNING id`;
  const chapters: string[] = [];
  for (const [i, [title, first, last]] of opts.chapters.entries()) {
    const [c] = await db<{ id: string }[]>`
      INSERT INTO book_chapters (book_id, number, title, first_page, last_page)
      VALUES (${b!.id}, ${i + 1}, ${title}, ${first}, ${last}) RETURNING id`;
    chapters.push(c!.id);
  }
  for (const k of childIds) await db`INSERT INTO book_children (book_id, student_id) VALUES (${b!.id}, ${k})`;
  await db`UPDATE books SET status = 'published' WHERE id = ${b!.id}`;
  return { bookId: b!.id, fileId: f!.id, chapters };
}

/** A parent's published concept diagram for a chapter (two concepts, synthetic). */
async function seedDiagram(db: Sql, parentId: string, chapterId: string) {
  await db.begin(async (tx) => {
    const [d] = await tx<{ id: string }[]>`SELECT concept_diagram_new_draft(${chapterId}, ${parentId}) AS id`;
    await tx`INSERT INTO concept_nodes (diagram_id, node_key, parent_key, position, title, explanation) VALUES
      (${d!.id}, 'centre', NULL, 0, 'Plants (sample)', 'What the chapter is about.'),
      (${d!.id}, 'roots', 'centre', 0, 'Roots (sample)', 'Roots take in water.')`;
    await tx`UPDATE chapter_concept_diagrams SET status = 'published', published_by = ${parentId} WHERE id = ${d!.id}`;
  });
}

async function family() {
  const parent = await seedParent(sql);
  const child = await seedChild(sql, parent.id);
  await sql`UPDATE student_profiles SET subjects = ${['science', 'maths']} WHERE account_id = ${child.id}`;
  return { parent, child };
}

/** Nothing of the book is kept in the browser's lasting storage (W-6, RC-8). */
async function nothingStored(page: Page) {
  const kept = await page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    caches: 'caches' in window ? (await caches.keys()).length : 0,
    idb:
      'databases' in indexedDB
        ? (await indexedDB.databases())
            .filter((d) => !d.name?.startsWith('__next'))
            .map((d) => d.name)
            .join(',')
        : '',
  }));
  expect(kept).toEqual({ local: 0, session: 0, caches: 0, idb: '' });
}

/** The colour at the middle of each drawn page's band, keyed by PDF page number. */
async function drawnBands(page: Page): Promise<Record<number, [number, number, number]>> {
  return page.evaluate(() => {
    const out: Record<number, [number, number, number]> = {};
    for (const c of document.querySelectorAll<HTMLCanvasElement>('canvas[data-testid="reader-page"]')) {
      if (!c.width || !c.height) continue;
      const d = c.getContext('2d')!.getImageData(Math.floor(c.width / 2), Math.floor(c.height * 0.12), 1, 1).data;
      if (d[3] === 0) continue;
      out[Number(c.dataset.page)] = [d[0]!, d[1]!, d[2]!];
    }
    return out;
  });
}

const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) <= 4);

test('S0-T01, T02, T05, T09, T16, T17: Read full chapter shows every page in order, with markers and zoom', async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const phone = info.project.name === 'phone';
  const { parent, child } = await family();
  const b = await seedBook(sql, parent.id, [child.id], {
    title: 'Science sample book (nine pages)',
    pages: 9,
    offset: 2,
    chapters: [
      ['Parts of a plant (sample)', 3, 8],
      ['Water (sample)', 9, 9],
    ],
  });
  const k = await (await browser.newContext()).newPage();
  const outside: string[] = [];
  k.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith('http') && !['127.0.0.1', 'localhost'].includes(u.hostname)) outside.push(r.url());
  });
  await childSignIn(k, child.username, child.password);
  await k.goto(`/books/${b.bookId}`);
  // S0-1: the book page lists the chapters first.
  await expect(k.getByRole('heading', { name: 'Chapters' })).toBeVisible();
  await expect(k.getByTestId('reader-chapter')).toHaveCount(2);
  await expect(k.getByTestId('reader-chapter').first()).toContainText('Book pages 2–7 · 6 pages');
  await noSeriousA11yIssues(k);
  if (phone) await expectNoHorizontalScroll(k);
  await shot(k, `${info.project.name}-1-book-page`, true);
  await k.getByRole('link', { name: 'Open chapter 1, Parts of a plant (sample)' }).click();
  await expect(k).toHaveURL(new RegExp(`/books/${b.bookId}\\?chapter=${b.chapters[0]}$`));
  await expect(k.getByRole('heading', { name: 'Chapter 1: Parts of a plant (sample)' })).toBeVisible();
  // RC-1, S0-2: six pages in order, each with its passive marker and its screen-reader label.
  const figures = k.getByRole('figure');
  await expect(figures).toHaveCount(6);
  for (let n = 3; n <= 8; n++) {
    await expect(figures.nth(n - 3)).toHaveAccessibleName(`PDF page ${n}, book page ${n - 1}`);
    await expect(figures.nth(n - 3)).toContainText(`PDF page ${n} · book page ${n - 1}`);
  }
  // RC-2: no page-by-page controls in Read full chapter.
  await expect(k.getByRole('button', { name: /Previous|Next ›/ })).toHaveCount(0);
  await expect(k.getByRole('spinbutton')).toHaveCount(0);
  await expect(k.getByRole('tab')).toHaveCount(0);
  await expect(
    k.getByRole('navigation', { name: 'Chapter views' }).getByRole('link', { name: 'Read full chapter' }),
  ).toHaveAttribute('aria-current', 'page');
  await noSeriousA11yIssues(k);
  if (phone) await expectNoHorizontalScroll(k);
  await expect.poll(async () => Object.keys(await drawnBands(k)).length).toBeGreaterThan(0);
  await shot(k, `${info.project.name}-2-read-top`);

  // RC-3, S0-T01: scroll to the end; every page is drawn with its own band colour, in order.
  const seen: Record<number, [number, number, number]> = {};
  for (let step = 0; step < 30; step++) {
    await expect.poll(async () => Object.keys(await drawnBands(k)).length).toBeGreaterThan(0);
    Object.assign(seen, await drawnBands(k));
    const atEnd = await k.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
    if (atEnd && Object.keys(seen).length >= 6) break;
    await k.evaluate(() => window.scrollBy({ top: 700, behavior: 'instant' }));
    await k.waitForTimeout(250);
  }
  expect(
    Object.keys(seen)
      .map(Number)
      .sort((x, y) => x - y),
  ).toEqual([3, 4, 5, 6, 7, 8]);
  measure('9-page book: PDF pages drawn in chapter 1, band colours checked', Object.keys(seen).join(','));
  for (const [n, rgb] of Object.entries(seen)) expect(near(rgb, band(Number(n))), `page ${n}`).toBe(true);
  await expect(k.getByText('End of chapter 1')).toBeVisible();
  await shot(k, `${info.project.name}-3-read-end`);
  await expect(k.getByRole('link', { name: 'Next: 2. Water (sample)' })).toBeVisible();

  // RC-5, S0-T05: zoom in on PDF page 4 (book page 3), then out; still on that page.
  await k.getByRole('figure', { name: 'PDF page 4, book page 3' }).evaluate((f) => {
    window.scrollTo({
      top: f.getBoundingClientRect().top + window.scrollY - window.innerHeight / 8,
      behavior: 'instant',
    });
  });
  await expect(k.getByTestId('reading-position')).toHaveText('Reading book page 3 of pages 2–7');
  measure('zoom 100%: reading position', await k.getByTestId('reading-position').innerText());
  await k.getByRole('button', { name: 'Zoom in' }).click();
  await expect(k.getByText('125%')).toBeVisible();
  await expect(k.getByTestId('reading-position')).toHaveText('Reading book page 3 of pages 2–7');
  measure('zoom 125%: reading position', await k.getByTestId('reading-position').innerText());
  await k.getByRole('button', { name: 'Zoom out' }).click();
  await k.getByRole('button', { name: 'Zoom out' }).click();
  await expect(k.getByText('75%')).toBeVisible();
  await expect(k.getByTestId('reading-position')).toHaveText('Reading book page 3 of pages 2–7');
  measure('zoom 75%: reading position', await k.getByTestId('reading-position').innerText());

  // S0-9: Back to top.
  await k.getByRole('button', { name: 'Back to top' }).click();
  await expect.poll(() => k.evaluate(() => window.scrollY)).toBeLessThan(5);
  await expect(k.getByRole('heading', { name: 'Chapter 1: Parts of a plant (sample)' })).toBeFocused();

  // S0-T16: keyboard only — Tab reaches the view switch, Enter opens Original PDF.
  await k.getByRole('heading', { name: 'Chapter 1: Parts of a plant (sample)' }).focus();
  let reached = false;
  for (let i = 0; i < 40 && !reached; i++) {
    await k.keyboard.press('Tab');
    reached = await k.evaluate(() => document.activeElement?.textContent === 'Original PDF');
  }
  expect(reached).toBe(true);
  await k.keyboard.press('Enter');
  await expect(k.getByTestId('book-page')).toBeVisible();
  await k.waitForTimeout(500);
  await shot(k, `${info.project.name}-4-original-pdf`);
  await noSeriousA11yIssues(k);
  await k.goBack();
  await expect(k.getByRole('figure')).toHaveCount(6);
  // S0-10: no sideways scrolling at 320 px wide at 100% zoom.
  await k.setViewportSize({ width: 320, height: 640 });
  await k.waitForTimeout(300);
  await expectNoHorizontalScroll(k);

  // RC-8, S0-T17: nothing kept, no request outside AA Pro, no download.
  await expect(k.getByRole('link', { name: /Download/ })).toHaveCount(0);
  await nothingStored(k);
  expect(outside).toEqual([]);
});

test('S0-T03, T04: a 60-page chapter keeps at most 12 pages drawn and the page being read still', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { parent, child } = await family();
  const b = await seedBook(sql, parent.id, [child.id], {
    title: 'Long sample book',
    pages: 60,
    offset: null,
    chapters: [['Long chapter (sample)', 1, 60]],
  });
  const k = await (await browser.newContext()).newPage();
  await childSignIn(k, child.username, child.password);
  await k.goto(`/books/${b.bookId}?chapter=${b.chapters[0]}`);
  await expect(k.getByRole('figure')).toHaveCount(60);
  const canvases = () => k.locator('canvas[data-testid="reader-page"]').count();
  let most = 0;
  let worstJump = 0;
  let steps = 0;
  for (let step = 0; step < 200; step++) {
    steps = step + 1;
    // The figure under the reading line, and where it is now.
    const before = await k.evaluate(() => {
      const line = window.innerHeight / 4;
      const f = [...document.querySelectorAll('figure')].find((x) => {
        const r = x.getBoundingClientRect();
        return r.top <= line && r.bottom >= line;
      });
      return f ? { label: f.getAttribute('aria-label'), top: f.getBoundingClientRect().top } : null;
    });
    await k.waitForTimeout(150); // neighbours draw meanwhile
    if (before) {
      const after = await k
        .getByRole('figure', { name: before.label!, exact: true })
        .evaluate((f) => f.getBoundingClientRect().top);
      worstJump = Math.max(worstJump, Math.abs(after - before.top));
    }
    most = Math.max(most, await canvases());
    const atEnd = await k.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
    if (atEnd) break;
    await k.evaluate(() => window.scrollBy({ top: 900, behavior: 'instant' }));
  }
  const viewport = k.viewportSize();
  measure('60-page chapter: viewport', `${viewport?.width}x${viewport?.height}`);
  measure('60-page chapter: scroll steps to the end', steps);
  measure('60-page chapter: most pages drawn at once (limit 12)', most);
  measure('60-page chapter: largest move of the page being read, px (limit 2)', worstJump.toFixed(2));
  expect(most).toBeGreaterThan(0);
  expect(most).toBeLessThanOrEqual(12);
  expect(worstJump).toBeLessThanOrEqual(2);
  // Pages above were released; going back to the top draws page 1 again.
  await expect(k.locator('canvas[data-testid="reader-page"][data-page="1"]')).toHaveCount(0);
  await k.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(k.locator('canvas[data-testid="reader-page"][data-page="1"]')).toHaveCount(1);
  expect(await canvases()).toBeLessThanOrEqual(12);
  measure('60-page chapter: page 1 released at the end and redrawn at the top', 'yes');
  measure('60-page chapter: pages drawn back at the top', await canvases());
});

test('S0-T06: Original PDF works page by page, and switching views or chapters downloads nothing more', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { parent, child } = await family();
  const b = await seedBook(sql, parent.id, [child.id], {
    title: 'Science sample book (switching)',
    pages: 9,
    offset: 2,
    chapters: [
      ['Parts of a plant (sample)', 3, 8],
      ['Water (sample)', 9, 9],
    ],
  });
  const k = await (await browser.newContext()).newPage();
  const fileRequests: Request[] = [];
  k.on('request', (r) => {
    if (new URL(r.url()).pathname === `/files/${b.fileId}`) fileRequests.push(r);
  });
  await childSignIn(k, child.username, child.password);
  await k.goto(`/books/${b.bookId}?chapter=${b.chapters[0]}`);
  await expect(k.locator('canvas[data-testid="reader-page"]').first()).toBeVisible();
  const afterFirstLoad = fileRequests.length;
  expect(afterFirstLoad).toBeGreaterThan(0);
  await k.getByRole('link', { name: 'Original PDF' }).click();
  await expect(k).toHaveURL(new RegExp(`\\?chapter=${b.chapters[0]}&view=original$`));
  await expect(k.getByText('PDF page 3 · book page 2')).toBeVisible();
  await expect(k.getByTestId('book-page')).toBeVisible();
  await k.getByRole('button', { name: 'Next ›' }).click();
  await expect(k.getByText('PDF page 4 · book page 3')).toBeVisible();
  await k.getByRole('link', { name: 'Read full chapter' }).click();
  await expect(k.getByRole('figure')).toHaveCount(6);
  await k.getByRole('link', { name: 'Next: 2. Water (sample)' }).click();
  await expect(k.getByRole('heading', { name: 'Chapter 2: Water (sample)' })).toBeVisible();
  await expect(k.getByRole('figure')).toHaveCount(1);
  measure('file requests after the first load (outline + pieces)', afterFirstLoad);
  measure('file requests after Original PDF, Next, Read full chapter and chapter 2', fileRequests.length);
  expect(fileRequests.length).toBe(afterFirstLoad);
  // The browser's Back button returns to the previous chapter and view.
  await k.goBack();
  await expect(k.getByRole('heading', { name: 'Chapter 1: Parts of a plant (sample)' })).toBeVisible();
  await k.goBack();
  await expect(k.getByTestId('book-page')).toBeVisible();
  await noSeriousA11yIssues(k);
  await nothingStored(k);
});

test('S0-T10, T11: the book page, a book used whole, a bad chapter, and every existing link form', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { parent, child } = await family();
  const teacher = await seedTeacher(sql);
  await seedActiveLink(sql, teacher.id, child.id, parent.id);
  await sql`UPDATE teacher_student_links SET subjects = ${['science']} WHERE teacher_id = ${teacher.id}`;
  const split = await seedBook(sql, parent.id, [child.id], {
    title: 'Science sample book (links)',
    pages: 9,
    offset: null,
    chapters: [
      ['Parts of a plant (sample)', 3, 8],
      ['Water (sample)', 9, 9],
    ],
  });
  const whole = await seedBook(sql, parent.id, [child.id], {
    title: 'Whole sample book',
    pages: 3,
    offset: null,
    chapters: [],
  });

  const k = await (await browser.newContext()).newPage();
  await childSignIn(k, child.username, child.password);
  // Library title → book page with chapters; library chapter → that chapter.
  await k.goto('/student/library');
  await k.getByRole('link', { name: 'Science sample book (links)' }).click();
  await expect(k.getByTestId('reader-chapter')).toHaveCount(2);
  await k.goto('/student/library');
  await k.getByRole('link', { name: '2. Water (sample)' }).click();
  await expect(k.getByRole('heading', { name: 'Chapter 2: Water (sample)' })).toBeVisible();
  // A book used whole opens on its pages.
  await k.goto('/student/library');
  await k.getByRole('link', { name: 'Whole sample book' }).click();
  await expect(k.getByRole('link', { name: 'Read full book' })).toHaveAttribute('aria-current', 'page');
  await expect(k.getByRole('figure')).toHaveCount(3);
  await k.goto(`/books/${whole.bookId}?view=original`);
  await expect(k.getByTestId('book-page')).toBeVisible();
  // An unknown chapter id: the list, with a note.
  await k.goto(`/books/${split.bookId}?chapter=${randomUUID()}`);
  await expect(k.getByRole('status')).toHaveText('That chapter isn’t available.');
  await expect(k.getByTestId('reader-chapter')).toHaveCount(2);
  // The existing address with view=original opens Original PDF directly.
  await k.goto(`/books/${split.bookId}?chapter=${split.chapters[0]}&view=original`);
  await expect(k.getByTestId('book-page')).toBeVisible();
  await expect(k.getByText('PDF page 3')).toBeVisible();

  // Parent book page → the reader, and the teacher's student page → the reader.
  const p = await (await browser.newContext()).newPage();
  await signInAs(p, parent.email);
  await p.goto(`/books/${split.bookId}?chapter=${split.chapters[1]}`);
  await expect(p.getByRole('heading', { name: 'Chapter 2: Water (sample)' })).toBeVisible();
  const t = await (await browser.newContext()).newPage();
  await signInAs(t, teacher.email);
  await t.goto(`/teacher/students/${child.id}`);
  await t.getByTestId('teacher-book').getByRole('link', { name: 'Science sample book (links)' }).click();
  await expect(t.getByTestId('reader-chapter')).toHaveCount(2);
  await expect(t.getByText('Science · view only')).toBeVisible();
});

test('S0-T12: other families, an unassigned child and a wrong-subject teacher get "not found", file pieces too', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { parent, child } = await family();
  const sibling = await seedChild(sql, parent.id);
  const maths = await seedTeacher(sql);
  await seedActiveLink(sql, maths.id, child.id, parent.id);
  await sql`UPDATE teacher_student_links SET subjects = ${['maths']} WHERE teacher_id = ${maths.id}`;
  const b = await seedBook(sql, parent.id, [child.id], {
    title: 'Private sample book',
    pages: 3,
    offset: null,
    chapters: [['Only chapter (sample)', 1, 3]],
  });
  const stranger = await seedParent(sql);
  const cases: Array<[string, (pg: Page) => Promise<void>]> = [
    ['other family', (pg) => signInAs(pg, stranger.email)],
    ['wrong-subject teacher', (pg) => signInAs(pg, maths.email)],
    ['unassigned child', (pg) => childSignIn(pg, sibling.username, sibling.password)],
  ];
  for (const [who, signIn] of cases) {
    const pg = await (await browser.newContext()).newPage();
    await signIn(pg);
    for (const url of [`/books/${b.bookId}`, `/books/${b.bookId}?chapter=${b.chapters[0]}&view=original`]) {
      await pg.goto(url);
      await expect(
        pg.getByRole('heading', { name: /not found|can't open|for grown-ups/i }),
        `${who} ${url}`,
      ).toBeVisible();
    }
    expect((await pg.request.get(`/files/${b.fileId}?outline=1`)).status(), who).toBe(404);
    expect((await pg.request.get(`/files/${b.fileId}?piece=0`)).status(), who).toBe(404);
  }
  const refused = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'BOOK_READ_REFUSED' AND details->>'bookId' = ${b.bookId}`;
  expect(refused[0]!.n).toBeGreaterThanOrEqual(6);
});

test('S0-T13: the Concept diagram link appears only with a published diagram and opens the RD-1 page', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { parent, child } = await family();
  const b = await seedBook(sql, parent.id, [child.id], {
    title: 'Science sample book (diagram)',
    pages: 9,
    offset: 2,
    chapters: [
      ['Parts of a plant (sample)', 3, 8],
      ['Water (sample)', 9, 9],
    ],
  });
  await seedDiagram(sql, parent.id, b.chapters[0]!);
  const k = await (await browser.newContext()).newPage();
  await childSignIn(k, child.username, child.password);
  await k.goto(`/books/${b.bookId}`);
  await expect(k.getByTestId('reader-chapter').first()).toContainText('Concept diagram');
  await expect(k.getByTestId('reader-chapter').nth(1)).not.toContainText('Concept diagram');
  // The RD-1 Concept diagrams block on the book page is unchanged.
  await expect(k.getByRole('navigation', { name: 'Concept diagrams' })).toBeVisible();
  await k.getByRole('link', { name: 'Open chapter 1, Parts of a plant (sample)' }).click();
  const views = k.getByRole('navigation', { name: 'Chapter views' });
  await expect(views.getByRole('link', { name: 'Concept diagram' })).toHaveAttribute(
    'href',
    `/books/${b.bookId}/diagram?chapter=${b.chapters[0]}`,
  );
  await views.getByRole('link', { name: 'Concept diagram' }).click();
  await expect(k.getByRole('heading', { name: 'Concept diagram: Parts of a plant (sample)' })).toBeVisible();
  await expect(k.getByText('Roots (sample)').first()).toBeVisible();
  await k.getByRole('link', { name: 'Back to the chapter' }).click();
  await expect(k).toHaveURL(new RegExp(`/books/${b.bookId}\\?chapter=${b.chapters[0]}$`));
  await expect(k.getByRole('heading', { name: 'Chapter 1: Parts of a plant (sample)' })).toBeVisible();
  // Chapter 2 has no diagram: no link, and no empty or disabled tab of any kind.
  await k.goto(`/books/${b.bookId}?chapter=${b.chapters[1]}`);
  await expect(k.getByRole('heading', { name: 'Chapter 2: Water (sample)' })).toBeVisible();
  await expect(k.getByRole('navigation', { name: 'Chapter views' }).getByRole('link')).toHaveCount(2);
  await expect(k.getByText(/Summary|Vocabulary|Flashcards|Quiz/)).toHaveCount(0);
});
