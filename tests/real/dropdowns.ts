import { mkdirSync } from 'node:fs';
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

/**
 * D-1 (BA defect review, 1 Jan 2027): every pill drop-down (PillSelect / FilterPopover) must open with every
 * choice drawn on top of the page, reachable and inside the window, also when the pill sits at the very bottom
 * of the window (AC-07, AC-08, AC-11).
 *
 * "Reachable" is a hit test: the point the user would press on each choice must land on that choice, not on the
 * card behind it. A choice cut off by a card edge fails this even though it is in the page. The page is moved
 * with window.scrollBy only (never element.scrollIntoView), because scrollIntoView would scroll a clipping card's
 * content and hide the defect.
 */

export const WIDTHS = [
  ['phone', 390, 844],
  ['tablet', 820, 1180],
  ['desktop', 1280, 900],
] as const;

export type DropdownReport = { width: string; pills: number; options: number };

const shots = process.env.D1_SHOTS;

async function hitOk(el: Locator): Promise<{ ok: boolean; hit: string; inWindow: boolean }> {
  return el.evaluate((node) => {
    // Inside the drop-down's own scrolling list, bring the choice into that list's view first.
    const list = node.closest('.overflow-y-auto') as HTMLElement | null;
    if (list) {
      const lr = list.getBoundingClientRect();
      const r0 = node.getBoundingClientRect();
      if (r0.top < lr.top || r0.bottom > lr.bottom) list.scrollTop += r0.top - lr.top;
    }
    let r = node.getBoundingClientRect();
    if (r.bottom > window.innerHeight - 4 || r.top < 4) {
      window.scrollBy(0, r.top - window.innerHeight / 2);
      r = node.getBoundingClientRect();
    }
    const x = r.left + r.width / 2;
    const y = r.top + Math.min(r.height / 2, 12);
    const hit = document.elementFromPoint(x, y);
    const ok = !!hit && (hit === node || node.contains(hit));
    const inWindow = r.left >= 0 && r.right <= document.documentElement.clientWidth + 0.5;
    const name = hit
      ? `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ''} "${(hit.textContent ?? '').trim().slice(0, 40)}"`
      : 'nothing';
    return { ok, hit: name, inWindow };
  });
}

/**
 * Opens every visible pill drop-down in `scope` at each width, with the pill moved to the bottom of the window,
 * and checks every choice. Returns what was checked so the caller can require that something was.
 */
export async function expectDropdownsReachable(
  page: Page,
  screen: string,
  opts: { scope?: Locator; widths?: ReadonlyArray<readonly [string, number, number]>; info?: TestInfo } = {},
): Promise<DropdownReport[]> {
  const scope = opts.scope ?? page.locator('main');
  const original = page.viewportSize();
  const report: DropdownReport[] = [];
  for (const [wn, w, h] of opts.widths ?? WIDTHS) {
    await page.setViewportSize({ width: w, height: h });
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${shots}/${screen}-${wn}-closed.png`, fullPage: true });
    }
    const pills = scope.locator('button[aria-controls][aria-expanded]');
    const n = await pills.count();
    let pillsChecked = 0;
    let optionsChecked = 0;
    for (let i = 0; i < n; i++) {
      const pill = pills.nth(i);
      if (!(await pill.isVisible())) continue;
      // AC-11: the pill at the very bottom of the window (or as low as the page allows).
      await pill.evaluate((el) => {
        const r = el.getBoundingClientRect();
        window.scrollBy(0, r.bottom - (window.innerHeight - 6));
      });
      // D-1 long titles: the closed pill stays inside the window and shows its whole value.
      const pillFit = await pill.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cut = [...el.querySelectorAll('span')].some((sp) => sp.scrollWidth > sp.clientWidth + 1);
        return { inside: r.left >= 0 && r.right <= document.documentElement.clientWidth + 0.5, cut };
      });
      expect(pillFit.inside, `${screen} ${wn}: pill ${i + 1} runs outside the window`).toBe(true);
      expect(pillFit.cut, `${screen} ${wn}: pill ${i + 1} value is cut short`).toBe(false);
      await pill.click();
      await expect(pill).toHaveAttribute('aria-expanded', 'true');
      const panel = page.locator(`[id="${await pill.getAttribute('aria-controls')}"]`);
      await expect(panel).toBeVisible();
      const label = (await pill.getAttribute('aria-label')) ?? `pill ${i + 1}`;
      if (shots && i === 0) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/${screen}-${wn}-open.png` });
      }
      const choices = panel.locator('button');
      const m = await choices.count();
      expect(m, `${screen} ${wn}: "${label}" has no choices`).toBeGreaterThan(0);
      for (let j = 0; j < m; j++) {
        const c = choices.nth(j);
        const r = await hitOk(c);
        const text = ((await c.textContent()) ?? '').trim();
        expect(r.ok, `${screen} ${wn}: "${label}" → "${text}" is covered (the press lands on ${r.hit})`).toBe(true);
        expect(r.inWindow, `${screen} ${wn}: "${label}" → "${text}" runs outside the window`).toBe(true);
        // D-1 long titles: the whole label is on screen (wrapped if needed), never cut short with "…".
        const cut = await c.evaluate((node) =>
          [...node.querySelectorAll('span')].some((sp) => sp.scrollWidth > sp.clientWidth + 1),
        );
        expect(cut, `${screen} ${wn}: "${label}" → "${text}" is cut short`).toBe(false);
        optionsChecked++;
      }
      await page.keyboard.press('Escape');
      await expect(pill).toHaveAttribute('aria-expanded', 'false');
      pillsChecked++;
    }
    report.push({ width: wn, pills: pillsChecked, options: optionsChecked });
  }
  if (original) await page.setViewportSize(original);
  await page.evaluate(() => window.scrollTo(0, 0));
  if (opts.info)
    await opts.info.attach(`dropdowns-${screen}`, { body: JSON.stringify(report), contentType: 'application/json' });
  console.warn(`[D-1] ${screen} ${JSON.stringify(report)}`);
  return report;
}

/** Fails unless at least one drop-down was actually checked at every width. */
export function expectChecked(report: DropdownReport[], screen: string) {
  for (const r of report) expect(r.pills, `${screen} ${r.width}: no drop-down found to check`).toBeGreaterThan(0);
}
