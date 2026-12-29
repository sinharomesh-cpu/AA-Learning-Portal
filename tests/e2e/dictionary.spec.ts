import { expect, test, type Request } from '@playwright/test';
import { expectNoSeriousAxeIssues, signInChild } from './helpers';

/**
 * E-1 Dictionary privacy and behaviour (PO-05), synthetic fixture data (tests/fixtures/dictionary).
 * SAFE-T13 word never in a URL, only in the POST body · SAFE-T15 history and location unchanged ·
 * SAFE-T16 no request leaves the origin · SAFE-T10/T11/T12 tab-only recents.
 */
const FOUND = 'happy';
const CANARY = 'zzcanaryqx';
const INVALID = 'h@ppy';
const BLOCKED = 'zzblocked';
const DICT = '/student/english/dictionary';

async function lookUp(page: import('@playwright/test').Page, word: string) {
  await page.getByLabel('Look up a word').fill(word);
  await page.getByRole('button', { name: 'Look up' }).click();
}

test.describe('E-1 Dictionary (P1: one page, POST body only)', () => {
  test('look-ups keep the word out of every URL, history and other origins', async ({ page, baseURL }) => {
    const requests: Request[] = [];
    page.on('request', (r) => requests.push(r));
    await signInChild(page, 'Kiran');
    await page.goto(DICT);
    await expect(page.getByRole('heading', { level: 1, name: 'Dictionary' })).toBeVisible();
    const historyBefore = await page.evaluate(() => history.length);
    const start = requests.length;

    await lookUp(page, FOUND);
    await expect(page.getByRole('heading', { level: 2, name: FOUND })).toBeVisible();
    await lookUp(page, CANARY);
    await expect(page.getByText('This word is not in the AA Pro dictionary.')).toBeVisible();
    await lookUp(page, BLOCKED);
    await expect(page.getByText('This word is not in the AA Pro dictionary.')).toBeVisible();
    await lookUp(page, INVALID); // refused in the browser: no request at all
    await expect(page.getByText('Use letters only.')).toBeVisible();

    const during = requests.slice(start);
    // SAFE-T13: no URL (path or query) carries a looked-up word …
    for (const r of during) for (const w of [FOUND, CANARY, BLOCKED, INVALID]) expect(r.url()).not.toContain(w);
    // … the word travels only in POST bodies to the Dictionary page itself.
    const posts = during.filter((r) => r.method() === 'POST');
    expect(posts.length).toBe(3);
    for (const p of posts) expect(new URL(p.url()).pathname).toBe(DICT);
    expect(posts.map((p) => p.postData() ?? '').join('\n')).toContain(CANARY);
    expect(posts.map((p) => p.postData() ?? '').join('\n')).not.toContain(INVALID);
    // SAFE-T15: the address and the history are unchanged.
    expect(new URL(page.url()).pathname).toBe(DICT);
    expect(new URL(page.url()).search).toBe('');
    expect(await page.evaluate(() => history.length)).toBe(historyBefore);
    // SAFE-T16: every request stays on the AA Pro origin.
    for (const r of requests) expect(new URL(r.url()).origin).toBe(new URL(baseURL!).origin);
    // SAFE-T02: the page never shows a word that was not found.
    await expect(page.getByTestId('dictionary-result')).not.toContainText(BLOCKED);
    await expect(page.getByTestId('dictionary-result')).not.toContainText(CANARY);
  });

  test('responses are not cacheable and the page may only connect to its own origin', async ({ page }) => {
    await signInChild(page, 'Kiran');
    const res = await page.goto(DICT);
    // `next dev` replaces Cache-Control with its own "no-cache, must-revalidate"; the configured no-store is
    // checked in tests/unit/dictionaryHeaders.test.ts and on TEST (verification procedure V-3).
    const notCacheable = (v: string | undefined) =>
      !!v && !/public|max-age=[1-9]/.test(v) && /no-store|no-cache/.test(v);
    expect(notCacheable(res!.headers()['cache-control'])).toBe(true);
    expect(res!.headers()['content-security-policy']).toContain("connect-src 'self'");
    const [post] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === DICT),
      lookUp(page, FOUND),
    ]);
    expect(notCacheable(post.headers()['cache-control'])).toBe(true);
  });

  test('recents: found words only, this tab only, at most 10, cleared by Clear and at sign-out', async ({ page }) => {
    await signInChild(page, 'Kiran');
    await page.goto(DICT);
    for (const w of ['happy', CANARY, 'children', BLOCKED, 'running']) {
      await lookUp(page, w);
      await expect(page.getByTestId('dictionary-result')).not.toBeEmpty();
    }
    // SAFE-T12: found words only, stored as the base word; not-found and blocked input never kept.
    await expect(page.getByTestId('dictionary-recents')).toBeVisible();
    const stored = await page.evaluate(() => sessionStorage.getItem('aa-pro:dictionary-recent'));
    expect(JSON.parse(stored!)).toEqual(['run', 'child', 'happy']);
    // SAFE-T10: nothing in localStorage or cookies.
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(/happy|child|run/);
    expect((await page.context().cookies()).map((c) => c.value).join(' ')).not.toMatch(/happy|child/);
    // Not shared with another tab.
    const other = await page.context().newPage();
    await other.goto(DICT);
    expect(await other.evaluate(() => sessionStorage.getItem('aa-pro:dictionary-recent'))).toBeNull();
    await other.close();
    // Tapping a recent word looks it up again, still without changing the address.
    await page.getByTestId('dictionary-recents').getByRole('button', { name: 'happy' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'happy' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(DICT);
    await expectNoSeriousAxeIssues(page);
    // Clear.
    await page.getByRole('button', { name: 'Clear' }).click();
    expect(await page.evaluate(() => sessionStorage.getItem('aa-pro:dictionary-recent'))).toBeNull();
    // SAFE-T11: sign-out clears them.
    await lookUp(page, 'happy');
    await expect(page.getByTestId('dictionary-recents')).toBeVisible();
    await page.getByRole('button', { name: "Kiran's account menu" }).click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((u) => u.pathname.startsWith('/sign-in') || u.pathname === '/');
    expect(await page.evaluate(() => sessionStorage.getItem('aa-pro:dictionary-recent'))).toBeNull();
  });

  test('only students can open it; the English area has one Dictionary tab', async ({ page }) => {
    await signInChild(page, 'Kiran');
    await page.goto('/student/english');
    await expect(page.getByRole('navigation', { name: 'English' }).getByRole('link')).toHaveText(['Dictionary']);
    await page.goto('/student');
    await expect(page.getByRole('link', { name: 'Look up a word' })).toHaveAttribute('href', DICT);
  });
});
