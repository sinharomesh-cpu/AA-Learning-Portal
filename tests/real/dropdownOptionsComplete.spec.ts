import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { signInAs } from './notificationHelpers';
import { seedChild, seedDb, seedParent } from './notificationSeed';

/**
 * D-1 / D-1A regression (BA reviews of 1 and 2 Jan 2027). Synthetic data in the throwaway database that
 * scripts/e2e-real.mjs creates and drops; nothing touches TEST or production.
 *
 * Add a book › Subject and Add chapters › Which book?, with two books whose titles differ only at the end:
 * at 390, 820 and 1280 px (desktop project, mouse and keyboard) and on a touch phone (phone project, taps), with the
 * pill near the top and at the bottom of the window. The test FAILS when:
 *  - an expected choice is missing, or there is an unexpected one;
 *  - a choice is clipped, covered or outside the window (the element on top at its centre is not the choice);
 *  - a choice's text is cut short ("…"), or the two similar titles cannot be told apart on screen;
 *  - the closed pill does not show the chosen value in full (cut short, overflowing the pill or the window, or the
 *    page scrolling sideways), after every mouse, touch and keyboard selection;
 *  - a choice cannot be chosen by a real press at its centre (mouse click or touch tap, no scrollIntoView), or by
 *    the keyboard (Enter to open, Tab/Shift+Tab to the choice, Enter), or focus does not return to the pill.
 * With D1_OUT set it also saves screenshots and a JSON record (evidence collection; the assertions do not depend
 * on it).
 */
const sql = seedDb();
const OUT = process.env.D1_OUT;
const fixture = (name: string) => readFileSync(join(process.cwd(), 'tests/fixtures/files', name));
const BOOK_A = 'Mathematics – Class 4 Revision Workbook with Practice Papers, Part 1 (sample)';
const BOOK_B = 'Mathematics – Class 4 Revision Workbook with Practice Papers, Part 2 (sample)';
const SUBJECTS = ['Choose a subject', 'Maths', 'Science', 'SST', 'English', 'Hindi', 'IT'];
const BOOKS = [`${BOOK_B} · 1 chapter`, `${BOOK_A} · 1 chapter`, 'Start a new book'];

type Record_ = Record<string, unknown>;
const record: Record_[] = [];

/**
 * Positions the CLOSED pill before it is opened (the only scrolling in the initial-state path): 'top' scrolls so the
 * pill sits 90 px below the window's top edge; 'bottom' scrolls so its bottom is 6 px above the window's bottom edge,
 * or as low as the page allows (a page cannot scroll above its start). Returns where the pill really is, so the
 * record shows the real position.
 */
async function place(pill: Locator, where: 'top' | 'bottom') {
  return pill.evaluate((el, w) => {
    const r = el.getBoundingClientRect();
    window.scrollBy(0, w === 'top' ? r.top - 90 : r.bottom - (window.innerHeight - 6));
    const n = el.getBoundingClientRect();
    return {
      pillTop: Math.round(n.top),
      pillBottom: Math.round(n.bottom),
      windowHeight: window.innerHeight,
      scrollY: window.scrollY,
    };
  }, where);
}

/**
 * Initial state, measured READ-ONLY straight after the panel opens (after two animation frames, so the layout
 * effect's width and sideways shift are painted). Nothing here scrolls the window or the list, or moves anything:
 * it records the panel's rectangle, the list's scroll state, each choice's rectangle, whether another element covers
 * any of the choice's centre and four inner corners, whether its text is cut, and whether it lies wholly inside the
 * panel's visible list area and the window. The window's scroll position before and after opening is recorded too,
 * so any scrolling done by the product itself (the browser bringing the focused choice into view) is visible.
 */
async function initialGeometry(panel: Locator) {
  return panel.evaluate(
    (root) =>
      new Promise<{
        panel: { left: number; top: number; right: number; bottom: number };
        list: { scrollTop: number; scrollHeight: number; clientHeight: number; top: number; bottom: number } | null;
        window: { width: number; height: number; scrollY: number };
        choices: Array<{
          text: string;
          rect: { left: number; top: number; right: number; bottom: number };
          covered: boolean;
          blockers: string[];
          inList: boolean;
          inPanel: boolean;
          inWindow: boolean;
          cut: boolean;
          lines: number;
          x: number;
          y: number;
        }>;
      }>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const pr = root.getBoundingClientRect();
            const listEl = root.querySelector('.overflow-y-auto') as HTMLElement | null;
            const lr = listEl?.getBoundingClientRect() ?? null;
            const vw = document.documentElement.clientWidth;
            const vh = window.innerHeight;
            const box = (r: DOMRect) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            const choices = [...root.querySelectorAll('button')].map((b) => {
              const r = b.getBoundingClientRect();
              // Inner corners 10 px in, clear of the option's rounded corners (a hit test respects border-radius).
              const inset = Math.min(10, r.width / 4, r.height / 4);
              const points: Array<[number, number]> = [
                [r.left + r.width / 2, r.top + r.height / 2],
                [r.left + inset, r.top + inset],
                [r.right - inset, r.top + inset],
                [r.left + inset, r.bottom - inset],
                [r.right - inset, r.bottom - inset],
              ];
              const blockers = points.flatMap(([x, y]) => {
                const t = document.elementFromPoint(x, y);
                return !t || !(t === b || b.contains(t))
                  ? [
                      `${Math.round(x)},${Math.round(y)}:${t ? t.tagName + '.' + String(t.className).slice(0, 60) : 'none'}`,
                    ]
                  : [];
              });
              const covered = blockers.length > 0;
              const span = b.querySelector('span');
              return {
                text: (b.textContent ?? '').trim(),
                rect: box(r),
                covered,
                blockers,
                inList: !lr || (r.top >= lr.top - 0.5 && r.bottom <= lr.bottom + 0.5),
                inPanel:
                  r.left >= pr.left - 0.5 &&
                  r.right <= pr.right + 0.5 &&
                  r.top >= pr.top - 0.5 &&
                  r.bottom <= pr.bottom + 0.5,
                inWindow: r.left >= 0 && r.right <= vw + 0.5 && r.top >= 0 && r.bottom <= vh + 0.5,
                cut: !!span && span.scrollWidth > span.clientWidth + 1,
                lines: span ? Math.round(span.getBoundingClientRect().height / 20) : 1,
                x: points[0]![0],
                y: points[0]![1],
              };
            });
            resolve({
              panel: box(pr),
              list:
                listEl && lr
                  ? {
                      scrollTop: listEl.scrollTop,
                      scrollHeight: listEl.scrollHeight,
                      clientHeight: listEl.clientHeight,
                      top: lr.top,
                      bottom: lr.bottom,
                    }
                  : null,
              window: { width: vw, height: vh, scrollY: window.scrollY },
              choices,
            });
          }),
        ),
      ),
  );
}

/** Opens the pill (a real click) and returns the read-only initial geometry, with the window scroll before opening. */
async function openAndMeasure(p: Page, pill: Locator) {
  const scrollBefore = await p.evaluate(() => window.scrollY);
  await pill.click();
  const panel = p.locator(`[id="${await pill.getAttribute('aria-controls')}"]`);
  await expect(panel).toBeVisible();
  return { panel, scrollBefore, g: await initialGeometry(panel) };
}

/** Initial-visibility acceptance: every expected choice, and nothing else, wholly visible and uncovered on opening. */
function expectInitiallyVisible(g: Awaited<ReturnType<typeof initialGeometry>>, expected: string[], tag: string) {
  expect(
    g.choices.map((c) => c.text),
    `${tag}: the choices`,
  ).toEqual(expected);
  const pr = g.panel;
  expect(
    pr.left >= 0 && pr.right <= g.window.width + 0.5,
    `${tag}: the panel is wider than or outside the window`,
  ).toBe(true);
  expect(pr.top >= 0 && pr.bottom <= g.window.height + 0.5, `${tag}: the panel is not wholly inside the window`).toBe(
    true,
  );
  if (g.list) {
    expect(g.list.scrollTop, `${tag}: the list opened already scrolled`).toBe(0);
    expect(
      g.list.scrollHeight <= g.list.clientHeight + 1,
      `${tag}: the list needs internal scrolling to show every choice`,
    ).toBe(true);
  }
  for (const c of g.choices) {
    expect(c.inPanel, `${tag}: "${c.text}" lies outside the panel`).toBe(true);
    expect(c.inList, `${tag}: "${c.text}" is outside the list's visible area`).toBe(true);
    expect(c.inWindow, `${tag}: "${c.text}" is outside the window`).toBe(true);
    expect(c.covered, `${tag}: "${c.text}" is clipped or covered (${c.blockers.join('; ')})`).toBe(false);
    expect(c.cut, `${tag}: "${c.text}" is cut short`).toBe(false);
  }
}

/**
 * The closed pill shows the chosen value in full: its value text equals the choice, no text inside it is cut
 * ("…" or overflow), the value lies inside the pill, the pill lies inside the window, and the page does not scroll
 * sideways. Fails otherwise.
 */
async function expectPillShows(pill: Locator, want: string, tag: string) {
  const f = await pill.evaluate((el) => {
    const spans = [...el.querySelectorAll('span')];
    const value = spans[spans.length - 1]!;
    const r = el.getBoundingClientRect();
    const v = value.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    return {
      value: (value.textContent ?? '').trim(),
      cut: spans.some((sp) => sp.scrollWidth > sp.clientWidth + 1),
      valueInside:
        v.left >= r.left - 0.5 && v.right <= r.right + 0.5 && v.top >= r.top - 0.5 && v.bottom <= r.bottom + 0.5,
      pillInside: r.left >= 0 && r.right <= vw + 0.5,
      pageScrollsSideways: document.documentElement.scrollWidth > vw + 1,
    };
  });
  expect(f.value, `${tag}: the pill shows the chosen value in full`).toBe(want);
  expect(f.cut, `${tag}: the pill's value "${want}" is cut short`).toBe(false);
  expect(f.valueInside, `${tag}: the pill's value overflows the pill`).toBe(true);
  expect(f.pillInside, `${tag}: the pill runs outside the window`).toBe(true);
  expect(f.pageScrollsSideways, `${tag}: the page scrolls sideways`).toBe(false);
}

async function check(p: Page, prefix: string, expected: string[], tag: string, how: 'mouse' | 'tap') {
  const pill = p.getByRole('button', { name: new RegExp(`^${prefix}: `) });
  for (const where of ['top', 'bottom'] as const) {
    // 1. Initial state: measured before anything scrolls (only place() positions the closed pill, before opening).
    const position = await place(pill, where);
    const { g, scrollBefore } = await openAndMeasure(p, pill);
    if (OUT) await p.screenshot({ path: `${OUT}/${tag}-${where}-open.png` });
    record.push({ tag, where, position, scrollBefore, initial: g });
    expectInitiallyVisible(g, expected, `${tag} ${where} (initial)`);
    await p.keyboard.press('Escape');
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    await expect(pill).toBeFocused();

    // 2. Interaction, only after the initial state passed: a real press at the centre measured on opening (no
    //    scrolling by the test) selects the choice, closes the panel, shows it in the pill and returns focus.
    const selected: string[] = [];
    for (const want of expected) {
      await place(pill, where);
      const { g: now } = await openAndMeasure(p, pill);
      expectInitiallyVisible(now, expected, `${tag} ${where} before pressing "${want}"`);
      const c = now.choices.find((x) => x.text === want)!;
      if (how === 'tap') await p.touchscreen.tap(c.x, c.y);
      else await p.mouse.click(c.x, c.y);
      await expect(pill).toHaveAttribute('aria-expanded', 'false');
      await expect(pill).toHaveAttribute('aria-label', `${prefix}: ${want}`);
      await expectPillShows(pill, want, `${tag} ${where} ${how} "${want}"`);
      if (how === 'mouse') await expect(pill).toBeFocused();
      if (OUT && want.includes('Part 2'))
        await p.screenshot({ path: `${OUT}/${tag}-${where}-selected-long-title.png` });
      selected.push(want);
    }
    record.push({ tag, where, [how]: selected });
  }
}

/** Keyboard: every choice, from whatever is selected, with Enter, Tab / Shift+Tab and Enter; focus back on the pill. */
async function keyboard(p: Page, pillName: RegExp, expected: string[], tag: string) {
  const pill = p.getByRole('button', { name: pillName });
  const chosen: string[] = [];
  for (const want of [...expected].reverse()) {
    await pill.focus();
    await p.keyboard.press('Enter');
    const panel = p.locator(`[id="${await pill.getAttribute('aria-controls')}"]`);
    await expect(panel).toBeVisible();
    const texts = (await panel.locator('button').allTextContents()).map((t) => t.trim());
    const from = texts.indexOf(((await p.evaluate(() => document.activeElement?.textContent)) ?? '').trim());
    expect(from, `${tag}: focus moves into the list when it opens`).toBeGreaterThanOrEqual(0);
    const to = texts.indexOf(want);
    for (let k = from; k < to; k++) await p.keyboard.press('Tab');
    for (let k = from; k > to; k--) await p.keyboard.press('Shift+Tab');
    await expect(panel.locator('button').nth(to)).toBeFocused();
    await p.keyboard.press('Enter');
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    expect(await pill.getAttribute('aria-label')).toMatch(
      new RegExp(`: ${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
    );
    await expect(pill).toBeFocused();
    await expectPillShows(pill, want, `${tag} keyboard "${want}"`);
    chosen.push(want);
  }
  record.push({ tag, keyboard: chosen });
}

test('D-1 / D-1A: Subject and Which book? show every choice in full and each can be chosen (mouse, keyboard, touch)', async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  const phone = info.project.name === 'phone';
  if (OUT) mkdirSync(OUT, { recursive: true });
  const parent = await seedParent(sql);
  const child = await seedChild(sql, parent.id);
  const p = await (await browser.newContext({ hasTouch: phone })).newPage();
  await signInAs(p, parent.email);
  // Two chapter-based books whose titles differ only near the end, made as a parent makes them.
  for (const [title, file] of [
    [BOOK_A, 'sample-book-contents.pdf'],
    [BOOK_B, 'sample-book-bookmarks.pdf'],
  ] as const) {
    await p.goto('/parent/content/books/chapters');
    if (title === BOOK_B) {
      await p.getByRole('button', { name: /^Book: / }).click();
      await p.getByRole('group', { name: 'Book' }).getByRole('button', { name: 'Start a new book' }).click();
    }
    await p.getByLabel('Book title').fill(title);
    await p.getByRole('button', { name: /^Subject: / }).click();
    await p.getByRole('group', { name: 'Subject' }).getByRole('button', { name: 'Maths', exact: true }).click();
    await p.getByLabel(new RegExp(child.name)).check();
    await p
      .getByLabel('Choose PDFs')
      .setInputFiles({ name: `Ch 1 ${file}`, mimeType: 'application/pdf', buffer: fixture(file) });
    await p.getByLabel(/I confirm I am allowed/).check();
    await p.getByRole('button', { name: 'Save and publish 1 chapter' }).click();
    await expect(p.getByText('Saved and published.')).toBeVisible({ timeout: 30_000 });
  }

  const widths: ReadonlyArray<readonly [string, number, number]> = phone
    ? [['phone-390', 390, 844]]
    : [
        ['mobile-390', 390, 844],
        ['tablet-820', 820, 1180],
        ['desktop-1280', 1280, 900],
      ];
  for (const [w, width, height] of widths) {
    await p.setViewportSize({ width, height });
    const how = phone ? 'tap' : 'mouse';
    await p.goto('/parent/content/books/new');
    if (OUT) await p.screenshot({ path: `${OUT}/addbook-subject-${w}-closed.png` });
    await check(p, 'Subject', SUBJECTS, `addbook-subject-${w}`, how);
    if (!phone) await keyboard(p, /^Subject: /, SUBJECTS, `addbook-subject-${w}`);

    await p.goto('/parent/content/books/chapters');
    if (OUT) await p.screenshot({ path: `${OUT}/chapters-whichbook-${w}-closed.png` });
    // The two similar titles are both shown in full, in the pill too, so they can be told apart.
    await check(p, 'Book', BOOKS, `chapters-whichbook-${w}`, how);
    if (!phone) await keyboard(p, /^Book: /, BOOKS, `chapters-whichbook-${w}`);
    // Explicitly: each long, similar title chosen, near the top and at the bottom of the window, is shown in full.
    const pill = p.getByRole('button', { name: /^Book: / });
    for (const where of ['top', 'bottom'] as const) {
      for (const want of BOOKS.slice(0, 2)) {
        await place(pill, where);
        await pill.click();
        await p
          .locator(`[id="${await pill.getAttribute('aria-controls')}"]`)
          .getByRole('button', { name: want, exact: true })
          .focus();
        await p.keyboard.press('Enter');
        await expect(pill).toBeFocused();
        await expectPillShows(pill, want, `${w} ${where} Book pill "${want}"`);
      }
    }
  }
  if (OUT) writeFileSync(`${OUT}/results-${info.project.name}.json`, JSON.stringify(record, null, 2));
});

/**
 * Documented behaviour, tested separately (NOT the initial-visibility criterion): in a window so short that the pill
 * really sits at its bottom edge (height = the pill's bottom + 6 px), the panel opens below the pill as everywhere
 * else; the browser brings the focused (selected) choice into view. The test asserts exactly that, then that every
 * other choice is reached by scrolling the PAGE (the test scrolls, as a user would) and chosen by a real click. The
 * panel does not open upwards: see the report, "Outstanding limitations".
 */
test('D-1 / D-1A short window: the pill at the very bottom edge; focused choice shown, the rest reached by page scroll', async ({
  browser,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'widths are set explicitly');
  test.setTimeout(180_000);
  if (OUT) mkdirSync(OUT, { recursive: true });
  const parent = await seedParent(sql);
  await seedChild(sql, parent.id);
  const p = await (await browser.newContext()).newPage();
  await signInAs(p, parent.email);
  const short: Record_[] = [];
  for (const width of [390, 820, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    await p.goto('/parent/content/books/new');
    const pill = p.getByRole('button', { name: /^Subject: / });
    const bottom = await pill.evaluate((el) => el.getBoundingClientRect().bottom + window.scrollY);
    await p.setViewportSize({ width, height: Math.round(bottom + 6) });
    await p.evaluate(() => window.scrollTo(0, 0));
    const position = await pill.evaluate((el) => ({
      pillBottom: Math.round(el.getBoundingClientRect().bottom),
      windowHeight: window.innerHeight,
    }));
    expect(position.windowHeight - position.pillBottom, `${width}: the pill is at the bottom edge`).toBeLessThanOrEqual(
      7,
    );
    const { panel, scrollBefore, g } = await openAndMeasure(p, pill);
    if (OUT) await p.screenshot({ path: `${OUT}/short-window-subject-${width}-open.png` });
    // Initial state, read-only: the focused choice is wholly visible and uncovered; the panel stays inside the
    // window's width; which other choices start outside the window is recorded.
    const focused = ((await p.evaluate(() => document.activeElement?.textContent)) ?? '').trim();
    const f = g.choices.find((c) => c.text === focused)!;
    expect(f.inWindow && !f.covered && !f.cut, `${width}: the focused choice "${focused}" is shown on opening`).toBe(
      true,
    );
    expect(
      g.panel.left >= 0 && g.panel.right <= g.window.width + 0.5,
      `${width}: the panel is inside the window's width`,
    ).toBe(true);
    expect(g.choices.map((c) => c.text)).toEqual(SUBJECTS);
    short.push({
      width,
      position,
      scrollBefore,
      scrollAfterOpen: g.window.scrollY,
      initiallyOutside: g.choices.filter((c) => !c.inWindow).map((c) => c.text),
    });
    // Interaction (separate): each choice reached by scrolling the page, then a real click at its centre.
    for (const want of SUBJECTS) {
      if (!(await panel.isVisible())) await pill.click();
      await panel.getByRole('button', { name: want, exact: true }).evaluate((b) => {
        const r = b.getBoundingClientRect();
        if (r.top < 0 || r.bottom > window.innerHeight) window.scrollBy(0, r.top - window.innerHeight / 2);
      });
      const c = await panel.getByRole('button', { name: want, exact: true }).evaluate((b) => {
        const r = b.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const t = document.elementFromPoint(x, y);
        return { x, y, onTop: !!t && (t === b || b.contains(t)) };
      });
      expect(c.onTop, `${width}: "${want}" can be pressed after scrolling the page`).toBe(true);
      await p.mouse.click(c.x, c.y);
      await expect(pill).toHaveAttribute('aria-label', `Subject: ${want}`);
      await expect(pill).toBeFocused();
    }
  }
  if (OUT) writeFileSync(`${OUT}/results-short-window.json`, JSON.stringify(short, null, 2));
});
