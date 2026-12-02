import { randomBytes } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeBookFormToken, STALE_FORM_MESSAGE, type BookFormKind } from '@/server/bookFormTokens';

/**
 * Action-level messages for the removal-side retry and D1 (RD-1 remediation Rev 2, BA review of
 * 11 Nov 2026, §3 and §4). The server functions are mocked to return each outcome; the tests check
 * what the parent or admin is told, and that a 'busy' outcome is never reported as saved (no
 * revalidation, no redirect). No database; synthetic ids.
 * Restored from the Rev 4 bundle (13 Nov 2026); the D1 part is adapted to the NEW LOCAL
 * IMPLEMENTATION's shared diagram actions (src/app/diagrams/actions.ts, one set for both authors).
 */
const m = vi.hoisted(() => ({
  session: {
    accountId: '00000000-0000-4000-8000-000000000001',
    role: 'parent',
    status: 'active',
    timeZone: 'Asia/Kolkata',
    mfaVerifiedAt: new Date() as Date | null,
  },
  revalidatePath: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
  updateTeacherLinks: vi.fn(),
  removeTeacher: vi.fn(),
  decideProfileChange: vi.fn(),
  setBookStatus: vi.fn(),
  setBookChapters: vi.fn(),
  saveDraft: vi.fn(),
  publish: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }));
vi.mock('next/navigation', () => ({ redirect: m.redirect }));
vi.mock('@/server/session', () => ({
  getRealSession: async () => ({ session: m.session }),
  getViewer: async () => ({ id: m.session.accountId, role: m.session.role, status: 'active', mfaPending: false }),
}));
vi.mock('@/server/requestInfo', () => ({ siteBaseUrl: async () => 'http://aa.test' }));
vi.mock('@/server/demo', () => ({ isDemoMode: () => false }));
vi.mock('@/server/db/client', () => ({ db: () => ({}) }));
vi.mock('@/server/teacherLinks', async (orig) => ({
  ...(await orig<object>()),
  updateTeacherLinks: m.updateTeacherLinks,
  removeTeacher: m.removeTeacher,
}));
vi.mock('@/server/admin', async (orig) => ({ ...(await orig<object>()), decideProfileChange: m.decideProfileChange }));
vi.mock('@/server/books', async (orig) => ({
  ...(await orig<object>()),
  setBookStatus: m.setBookStatus,
  setBookChapters: m.setBookChapters,
}));
vi.mock('@/server/conceptDiagrams', async (orig) => ({
  ...(await orig<object>()),
  saveDraft: m.saveDraft,
  publish: m.publish,
}));

const { updateLinksAction, removeTeacherAction } = await import('@/app/parent/teachers/actions');
const { decideProfileChangeAction } = await import('@/app/admin/actions');
const { setBookChaptersAction, publishBookAction, bookChildrenAction, archiveBookAction } =
  await import('@/app/parent/content/actions');
const { saveDraftAction, publishAction } = await import('@/app/diagrams/actions');

const LINKS_BUSY =
  "Someone else was changing this teacher's links at the same moment, so nothing was saved. Please try again.";
const BOOK_BUSY = 'This book was being changed at the same moment, so nothing was saved. Please try again.';
const BUSY = { ok: false, reason: 'busy' };
const ID = '00000000-0000-4000-8000-0000000000aa';
const form = (o: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};

beforeEach(() => {
  vi.clearAllMocks();
  m.session = { ...m.session, role: 'parent', mfaVerifiedAt: new Date() };
});

/** A 'busy' outcome must not look like success: nothing revalidated, no redirect. */
const notSaved = () => {
  expect(m.revalidatePath).not.toHaveBeenCalled();
  expect(m.redirect).not.toHaveBeenCalled();
};

describe('T1/T2 parent teacher links', () => {
  it("updateLinksAction: 'busy' tells the parent nothing was saved and keeps their ticks", async () => {
    m.updateTeacherLinks.mockResolvedValue(BUSY);
    const r = await updateLinksAction({}, form({ teacherId: ID }));
    expect(r).toMatchObject({ error: LINKS_BUSY });
    expect(r).toHaveProperty('values');
    notSaved();
  });
  it("removeTeacherAction: 'busy' tells the parent nothing was saved", async () => {
    m.removeTeacher.mockResolvedValue(BUSY);
    expect(await removeTeacherAction({}, form({ teacherId: ID }))).toMatchObject({ error: LINKS_BUSY });
    notSaved();
  });
  it('removeTeacherAction: other refusals keep their existing message', async () => {
    m.removeTeacher.mockResolvedValue({ ok: false, reason: 'not_found' });
    expect(await removeTeacherAction({}, form({ teacherId: ID }))).toMatchObject({
      error: 'This teacher is no longer linked to your children.',
    });
  });
});

describe('A3 admin profile-change decision', () => {
  it("'busy': the decision was not recorded; try again", async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.decideProfileChange.mockResolvedValue(BUSY);
    expect(await decideProfileChangeAction({}, form({ teacherId: ID, decision: 'approve', note: 'Fine' }))).toEqual({
      error:
        'Another change for this teacher was being saved at the same moment, so this decision was not recorded. Please try again.',
    });
    notSaved();
  });
  it("'not_found' keeps its existing message", async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.decideProfileChange.mockResolvedValue({ ok: false, reason: 'not_found' });
    expect(await decideProfileChangeAction({}, form({ teacherId: ID, decision: 'approve', note: 'Fine' }))).toEqual({
      error: 'This change has already been decided or was withdrawn.',
    });
  });
});

describe('B1/B3 book changes', () => {
  // Rev 5: every book-page form carries a signed token (stale-form protection); valid ones here.
  const tok = (kind: BookFormKind) =>
    makeBookFormToken({ kind, bookId: ID, parentId: m.session.accountId, revision: '3' });
  beforeAll(() => {
    process.env.AUTH_SECRET = randomBytes(32).toString('hex');
  });
  it("setBookChaptersAction: 'busy'", async () => {
    m.setBookChapters.mockResolvedValue(BUSY);
    expect(await setBookChaptersAction(ID, { chapters: [], method: null, pageOffset: null }, tok('chapters'))).toEqual({
      ok: false,
      message: BOOK_BUSY,
    });
    notSaved();
  });
  it("publishBookAction: 'busy'; 'invalid' keeps its message", async () => {
    m.setBookStatus.mockResolvedValue(BUSY);
    expect(await publishBookAction(ID, true, tok('publish'))).toEqual({ ok: false, message: BOOK_BUSY });
    m.setBookStatus.mockResolvedValue({ ok: false, reason: 'invalid' });
    expect(await publishBookAction(ID, true, tok('publish'))).toEqual({
      ok: false,
      message: 'Choose at least one child, and add at least one chapter, before publishing.',
    });
    notSaved();
  });
  it("bookChildrenAction: 'busy' is not reported as 'choose your own children'", async () => {
    m.setBookStatus.mockResolvedValue(BUSY);
    expect(await bookChildrenAction({}, form({ bookId: ID, child: [ID], formToken: tok('children') }))).toMatchObject({
      error: BOOK_BUSY,
    });
    m.setBookStatus.mockResolvedValue({ ok: false, reason: 'children' });
    expect(await bookChildrenAction({}, form({ bookId: ID, child: [ID], formToken: tok('children') }))).toMatchObject({
      error: 'Choose your own children only.',
    });
    notSaved();
  });
  it("archiveBookAction: 'busy'", async () => {
    m.setBookStatus.mockResolvedValue(BUSY);
    expect(await archiveBookAction({}, form({ bookId: ID, formToken: tok('archive') }))).toMatchObject({
      error: BOOK_BUSY,
    });
    notSaved();
  });
});

describe('Rev 5 stale forms at the action layer', () => {
  beforeAll(() => {
    process.env.AUTH_SECRET = randomBytes(32).toString('hex');
  });
  const tok = (kind: BookFormKind, o: { bookId?: string; parentId?: string } = {}) =>
    makeBookFormToken({ kind, bookId: o.bookId ?? ID, parentId: o.parentId ?? m.session.accountId, revision: '3' });
  it('missing, tampered, wrong-kind, wrong-book or wrong-parent tokens are refused before the server function runs', async () => {
    const bad = [
      undefined,
      'garbage',
      `${tok('children').slice(0, -3)}abc`,
      tok('publish'),
      tok('children', { bookId: '00000000-0000-4000-8000-0000000000bb' }),
      tok('children', { parentId: '00000000-0000-4000-8000-0000000000cc' }),
    ];
    for (const t of bad) {
      const fd = form({ bookId: ID, child: [ID], ...(t ? { formToken: t } : {}) });
      expect(await bookChildrenAction({}, fd)).toMatchObject({ error: STALE_FORM_MESSAGE });
    }
    expect(await publishBookAction(ID, true)).toEqual({ ok: false, message: STALE_FORM_MESSAGE });
    expect(await setBookChaptersAction(ID, { chapters: [], method: null, pageOffset: null }, 'x')).toEqual({
      ok: false,
      message: STALE_FORM_MESSAGE,
    });
    expect(m.setBookStatus).not.toHaveBeenCalled();
    expect(m.setBookChapters).not.toHaveBeenCalled();
    notSaved();
  });
  it('a stale revision found in the transaction gives the exact message', async () => {
    m.setBookStatus.mockResolvedValue({ ok: false, reason: 'stale' });
    expect(await archiveBookAction({}, form({ bookId: ID, formToken: tok('archive') }))).toMatchObject({
      error: STALE_FORM_MESSAGE,
    });
    expect(m.setBookStatus).toHaveBeenCalledWith(
      expect.anything(),
      m.session.accountId,
      ID,
      { archive: true },
      expect.any(Date),
      {
        revision: '3',
      },
    );
    notSaved();
  });
});

describe('D1 messages', () => {
  const EMPTY = { nodes: [], links: [], sourceNote: null };
  it("'too_many' names the configured limits carried in the detail", async () => {
    m.saveDraft.mockResolvedValue({ ok: false, error: 'too_many', detail: '12:15' });
    expect(await saveDraftAction(ID, EMPTY)).toEqual({
      ok: false,
      message: 'A concept diagram can have at most 12 concepts and 15 links.',
    });
    notSaved();
  });
  it("'too_many' without a usable detail falls back to a message with no numbers", async () => {
    m.saveDraft.mockResolvedValue({ ok: false, error: 'too_many' });
    expect(await saveDraftAction(ID, EMPTY)).toEqual({
      ok: false,
      message: 'This concept diagram has more concepts or links than allowed.',
    });
  });
  it("'unavailable' (D1 not configured or schema not ready) and 'busy' change nothing", async () => {
    m.publish.mockResolvedValue({ ok: false, error: 'unavailable' });
    expect(await publishAction(ID)).toEqual({
      ok: false,
      message: 'Concept diagrams are not available right now. Nothing was changed.',
    });
    m.publish.mockResolvedValue({ ok: false, error: 'busy' });
    expect(await publishAction(ID)).toEqual({
      ok: false,
      message: 'AA Pro was busy and nothing was changed. Please try again.',
    });
    notSaved();
  });
  it('a teacher publish reports the server-computed number of students', async () => {
    m.session = { ...m.session, role: 'teacher' };
    m.publish.mockResolvedValue({ ok: true, value: { version: 3, recipients: 2 } });
    expect(await publishAction(ID)).toEqual({
      ok: true,
      version: 3,
      recipients: 2,
      message: 'Version 3 is now shared with 2 students.',
    });
  });
  it('a student or admin session cannot act (SEC-1)', async () => {
    for (const role of ['student', 'admin']) {
      m.session = { ...m.session, role };
      expect(await saveDraftAction(ID, EMPTY)).toMatchObject({ ok: false });
    }
    expect(m.saveDraft).not.toHaveBeenCalled();
  });
});
