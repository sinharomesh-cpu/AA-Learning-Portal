import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import sharp from 'sharp';
import { expectChecked, expectDropdownsReachable } from './dropdowns';
import { signInAs } from './notificationHelpers';
import { seedActiveLink, seedChild, seedDb, seedParent, seedTeacher } from './notificationSeed';

/**
 * D-1 / D-2 / D-3 (BA defect review and fix instruction, 1 Jan 2027). Synthetic data only.
 * - The "Which book?" drop-down on Add chapters shows every book and "Start a new book", which can be chosen by
 *   mouse, keyboard and touch, and creating a new book leaves the existing one unchanged (AC-01 to AC-06).
 * - Every pill drop-down on the 13 screens that use the shared component opens over the page at 390, 820 and
 *   1280 px, also from the bottom of the window (AC-07, AC-08, AC-11). The three public teacher screens are
 *   checked inside superadmin.spec.ts, where a published listing exists.
 */

const sql = seedDb();
const fixture = (name: string) => readFileSync(join(process.cwd(), 'tests/fixtures/files', name));
const pagePhoto = () =>
  sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 240, g: 200, b: 120 } } })
    .png()
    .toBuffer();

async function bookRows(parent: string) {
  return sql<{ id: string; title: string; subject: string; chapters: string[] }[]>`
    SELECT b.id, b.title, b.subject,
           COALESCE(array_agg(c.number || '. ' || c.title ORDER BY c.number) FILTER (WHERE c.id IS NOT NULL), '{}') AS chapters
    FROM books b LEFT JOIN book_chapters c ON c.book_id = b.id
    WHERE b.owner_id = ${parent} GROUP BY b.id ORDER BY b.created_at`;
}

test('Which book? lists every book and "Start a new book"; a new book is made and the old one is unchanged (AC-01–AC-07, AC-11)', async ({
  browser,
}, info) => {
  const phone = info.project.name === 'phone';
  const parent = await seedParent(sql);
  const child = await seedChild(sql, parent.id);
  const p = await (await browser.newContext({ hasTouch: phone })).newPage();
  await signInAs(p, parent.email);

  // The first chapter-based book, as a parent makes it today (D-3: the new Book title hint is shown).
  await p.goto('/parent/content/books/chapters');
  await expect(
    p.getByText('Enter a name that identifies your book, for example, Mathematics – Class 4.'),
  ).toBeVisible();
  await p.getByLabel('Book title').fill('Mathematics – Class 4 (sample)');
  await p.getByRole('button', { name: /^Subject: / }).click();
  await p.getByRole('group', { name: 'Subject' }).getByRole('button', { name: 'Maths', exact: true }).click();
  await p.getByLabel(new RegExp(child.name)).check();
  await p.getByLabel('Choose PDFs').setInputFiles({
    name: 'Ch 3 Fractions (sample).pdf',
    mimeType: 'application/pdf',
    buffer: fixture('sample-book-contents.pdf'),
  });
  await p.getByLabel(/I confirm I am allowed/).check();
  await p.getByRole('button', { name: 'Save and publish 1 chapter' }).click();
  await expect(p.getByText('Saved and published.')).toBeVisible({ timeout: 30_000 });
  const before = await bookRows(parent.id);
  expect(before).toHaveLength(1);

  // AC-01, AC-06: the existing book with "1 chapter"; AC-02: "Start a new book" is drawn and reachable.
  await p.goto('/parent/content/books/chapters');
  const pill = p.getByRole('button', { name: /^Book: / });
  await expect(pill).toHaveAccessibleName('Book: Mathematics – Class 4 (sample) · 1 chapter');
  const report = await expectDropdownsReachable(p, phone ? 'add-chapters-phone-project' : 'add-chapters', {
    scope: p.getByRole('region', { name: '1 · Which book?' }),
    info,
  });
  expectChecked(report, 'add-chapters');
  for (const r of report) expect(r.options, `${r.width}: the book and "Start a new book"`).toBe(2);

  // AC-03: choose "Start a new book" by touch (phone) or by keyboard (desktop); mouse is covered above.
  await pill.scrollIntoViewIfNeeded();
  const group = p.getByRole('group', { name: 'Book' });
  if (phone) {
    await pill.tap();
    await group.getByRole('button', { name: 'Start a new book' }).tap();
  } else {
    await pill.focus();
    await p.keyboard.press('Enter');
    await expect(group.getByRole('button', { name: /Mathematics – Class 4/ })).toBeFocused();
    await p.keyboard.press('Tab');
    await expect(group.getByRole('button', { name: 'Start a new book' })).toBeFocused();
    await p.keyboard.press('Enter');
  }
  await expect(pill).toHaveAccessibleName('Book: Start a new book');
  await expect(pill).toBeFocused();

  // AC-04: the new-book fields, with the D-3 hint.
  await expect(p.getByLabel('Book title')).toBeVisible();
  await expect(
    p.getByText('Enter a name that identifies your book, for example, Mathematics – Class 4.'),
  ).toBeVisible();
  await expect(p.getByRole('button', { name: /^Subject: / })).toBeVisible();
  await expect(p.getByText('Who can read this book')).toBeVisible();

  // AC-05: save a second book (one photo chapter); the first book is unchanged.
  await p.getByLabel('Book title').fill('Science – Class 4 (sample)');
  await p.getByRole('button', { name: /^Subject: / }).click();
  await p.getByRole('group', { name: 'Subject' }).getByRole('button', { name: 'Science', exact: true }).click();
  await p.getByLabel(new RegExp(child.name)).check();
  await p.getByRole('button', { name: 'Add a chapter from photos' }).click();
  const entry = p.getByTestId('chapter-entry').first();
  await entry
    .getByLabel('+ Add photos')
    .setInputFiles([{ name: 'IMG_0001.png', mimeType: 'image/png', buffer: await pagePhoto() }]);
  await expect(entry.getByTestId('photo-page')).toHaveCount(1);
  await entry.getByLabel('Chapter title').fill('Plants (sample)');
  await p.getByLabel(/I confirm I am allowed/).check();
  await p.getByRole('button', { name: 'Save and publish 1 chapter' }).click();
  await expect(p.getByText('Saved and published.')).toBeVisible({ timeout: 30_000 });
  const after = await bookRows(parent.id);
  expect(after).toHaveLength(2);
  expect(after[0]).toEqual(before[0]);
  expect(after[1]).toMatchObject({
    title: 'Science – Class 4 (sample)',
    subject: 'science',
    chapters: ['1. Plants (sample)'],
  });

  // Both books now listed, each "· 1 chapter", and still all reachable.
  await p.goto('/parent/content/books/chapters');
  await p.getByRole('button', { name: /^Book: / }).click();
  const names = await p.getByRole('group', { name: 'Book' }).getByRole('button').allTextContents();
  // Every book (newest first, as the page lists them) and then "Start a new book".
  const trimmed = names.map((t) => t.trim());
  expect([...trimmed.slice(0, 2)].sort()).toEqual([
    'Mathematics – Class 4 (sample) · 1 chapter',
    'Science – Class 4 (sample) · 1 chapter',
  ]);
  expect(trimmed[2]).toBe('Start a new book');
  await p.keyboard.press('Escape');
  const again = await expectDropdownsReachable(p, 'add-chapters-two-books', {
    scope: p.getByRole('region', { name: '1 · Which book?' }),
    widths: [['phone', 390, 844]],
  });
  expect(again[0]!.options).toBe(3);
});

test.describe('the same drop-down on the other screens (AC-07, AC-08, AC-11)', () => {
  // Each check already runs at 390, 820 and 1280 px; once is enough.
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'desktop', 'All widths are checked inside the test');
  });

  test('parent screens: child forms (add and edit), new book', async ({ page }, info) => {
    const parent = await seedParent(sql);
    const child = await seedChild(sql, parent.id);
    await signInAs(page, parent.email);
    // Add a child: the privacy notice and guardian consent come first (board 16), then the form.
    await page.goto('/parent/children/new');
    if (await page.getByRole('heading', { level: 1, name: 'Before you add your child' }).isVisible()) {
      await page.getByRole('checkbox', { name: /parent or legal guardian/ }).check();
      await page.getByRole('checkbox', { name: /AI lessons/ }).check();
      await page.getByRole('button', { name: 'Agree and continue' }).click();
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Add a child' })).toBeVisible();
    expectChecked(await expectDropdownsReachable(page, 'parent-child-add', { info }), 'parent-child-add');
    await page.goto(`/parent/children/${child.id}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expectChecked(await expectDropdownsReachable(page, 'parent-child-edit', { info }), 'parent-child-edit');
    await page.goto('/parent/content/books/new');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expectChecked(await expectDropdownsReachable(page, 'parent-new-book', { info }), 'parent-new-book');
  });

  test('teacher screens: homework list, homework builder, profile, resources', async ({ page }, info) => {
    const teacher = await seedTeacher(sql);
    // A linked student, so "Share a resource" shows its form (with the Type drop-down).
    const parent = await seedParent(sql);
    const child = await seedChild(sql, parent.id);
    await seedActiveLink(sql, teacher.id, child.id, parent.id);
    await signInAs(page, teacher.email);
    for (const [path, screen] of [
      ['/teacher/homework', 'teacher-homework-list'],
      ['/teacher/homework/new', 'teacher-homework-builder'],
      ['/teacher/profile', 'teacher-profile'],
      ['/teacher/resources', 'teacher-resources'],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
      expectChecked(await expectDropdownsReachable(page, screen, { info }), screen);
    }
  });

  test('admin screens: accounts, audit log', async ({ page, context }, info) => {
    // A synthetic Admin with a security-checked session, written straight into the throwaway test database
    // (the Admin sign-in journey itself is covered in superadmin.spec.ts).
    const hex = randomBytes(4).toString('hex');
    const [sa] = await sql<{ id: string }[]>`
      SELECT id FROM accounts WHERE role = 'superadmin' LIMIT 1`;
    const [admin] = await sql<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name, email_verified_at)
      VALUES ('admin', 'active', ${`d1-admin-${hex}@example.com`}, 'D1 Sample Admin', now()) RETURNING id`;
    await sql`INSERT INTO admin_permissions (account_id, permissions, granted_by)
              VALUES (${admin!.id}, ${['accounts', 'audit_log']}, ${sa?.id ?? null})`;
    const token = randomBytes(32).toString('base64url');
    await sql`
      INSERT INTO sessions (id_hash, account_id, credential_version, created_at, last_seen_at, idle_expires_at,
                            absolute_expires_at, reauthenticated_at, mfa_verified_at)
      VALUES (${createHash('sha256').update(token, 'utf8').digest()}, ${admin!.id}, 1, now(), now(),
              now() + interval '25 minutes', now() + interval '7 hours', now(), now())`;
    await context.addCookies([{ name: 'aa_session', value: token, url: info.project.use.baseURL as string }]);
    for (const [path, screen] of [
      ['/admin/accounts', 'admin-accounts'],
      ['/admin/audit-log', 'admin-audit-log'],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
      expectChecked(await expectDropdownsReachable(page, screen, { info }), screen);
    }
  });

  test('sign-up: create account', async ({ page }, info) => {
    await page.goto('/create-account');
    await expect(page.getByRole('heading', { level: 1, name: 'Create an account' })).toBeVisible();
    await openTeacherChoiceIfNeeded(page);
    expectChecked(await expectDropdownsReachable(page, 'create-account', { info }), 'create-account');
  });
});

/** The sign-up form shows its drop-down once a role is chosen. */
async function openTeacherChoiceIfNeeded(page: Page) {
  if ((await page.locator('main button[aria-controls][aria-expanded]').count()) > 0) return;
  const parentRole = page.getByRole('radio', { name: /A parent/ });
  if (await parentRole.count()) await parentRole.check();
}
