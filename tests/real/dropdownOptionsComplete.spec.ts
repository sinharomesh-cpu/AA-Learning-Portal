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

/** Scroll so the pill sits near the top of the window, or with its bottom 6 px above the window's bottom edge. */
async function place(pill: Locator, where: 'top' | 'bottom') {
  await pill.evaluate((el, w) => {
    const r = el.getBoundingClientRect();
    window.scrollBy(0, w === 'top' ? r.top - 90 : r.bottom - (window.innerHeight - 6));
  }, where);
}

/** The open panel's choices: text, on-top at centre, inside the window, text cut, and the centre point. */
async function inspect(panel: Locator) {
  return panel.evaluate((root) =>
    [...root.querySelectorAll('button')].map((b) => {
      const list = b.closest('.overflow-y-auto') as HTMLElement | null;
      if (list) {
        const lr = list.getBoundingClientRect();
        const r0 = b.getBoundingClientRect();
        if (r0.top < lr.top || r0.bottom > lr.bottom) list.scrollTop += r0.top - lr.top;
      }
      let r = b.getBoundingClientRect();
      if (r.bottom > window.innerHeight || r.top < 0) {
        window.scrollBy(0, r.top - window.innerHeight / 2);
        r = b.getBoundingClientRect();
      }
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      const span = b.querySelector('span');
      return {
        text: (b.textContent ?? '').trim(),
        onTop: !!top && (top === b || b.contains(top)),
        inWindow:
          r.left >= 0 &&
          r.right <= document.documentElement.clientWidth + 0.5 &&
          r.top >= 0 &&
          r.bottom <= window.innerHeight,
        cut: !!span && span.scrollWidth > span.clientWidth + 1,
        lines: span ? Math.round(span.getBoundingClientRect().height / 20) : 1,
        x,
        y,
      };
    }),
  );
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
    // Presence, reachability and readability of every choice.
    await place(pill, where);
    await pill.click();
    const panel = p.locator(`[id="${await pill.getAttribute('aria-controls')}"]`);
    await expect(panel).toBeVisible();
    if (OUT) await p.screenshot({ path: `${OUT}/${tag}-${where}-open.png` });
    const choices = await inspect(panel);
    expect(
      choices.map((c) => c.text),
      `${tag} ${where}: the choices`,
    ).toEqual(expected);
    for (const c of choices) {
      expect(c.onTop, `${tag} ${where}: "${c.text}" is clipped or covered`).toBe(true);
      expect(c.inWindow, `${tag} ${where}: "${c.text}" is outside the window`).toBe(true);
      expect(c.cut, `${tag} ${where}: "${c.text}" is cut short`).toBe(false);
    }
    if (OUT) await p.screenshot({ path: `${OUT}/${tag}-${where}-open-end.png` });
    await p.keyboard.press('Escape');
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    await expect(pill).toBeFocused();
    record.push({
      tag,
      where,
      choices: choices.map(({ text, onTop, inWindow, cut, lines }) => ({ text, onTop, inWindow, cut, lines })),
    });

    // A real press at the centre of each choice selects it, closes the panel and returns focus to the pill.
    const selected: string[] = [];
    for (const want of expected) {
      await place(pill, where);
      await pill.click();
      const c = (await inspect(panel)).find((x) => x.text === want)!;
      expect(c.onTop, `${tag} ${where}: "${want}" cannot be pressed`).toBe(true);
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
