import { randomBytes } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOOK_CHANGES_UNAVAILABLE,
  makeBookFormToken,
  readBookFormToken,
  STALE_FORM_MESSAGE,
  type BookFormKind,
} from '@/server/bookFormTokens';

/**
 * Action-level behaviour added for the RD-1 release candidate (PO direction 14 Nov 2026):
 * Q1 fail closed, Q2 upload continuation chain, L-1 and L-2 messages, and the oversight actions.
 * Server functions are mocked; the tests check what the action refuses BEFORE calling them, what it
 * tells the person, and that a refusal is never reported as saved. No database; synthetic ids.
 */
const m = vi.hoisted(() => ({
  session: {
    accountId: '00000000-0000-4000-8000-000000000001',
    role: 'parent',
    status: 'active',
    timeZone: 'Asia/Kolkata',
    mfaVerifiedAt: new Date() as Date | null,
  },
  mfaPending: false,
  demo: false,
  installed: true,
  revalidatePath: vi.fn(),
  createChapterBook: vi.fn(),
  startChapter: vi.fn(),
  finishChapter: vi.fn(),
  discardChapter: vi.fn(),
  archiveChapter: vi.fn(),
  setBookStatus: vi.fn(),
  takeDownDiagram: vi.fn(),
  restoreDiagram: vi.fn(),
  auditOversightRefusal: vi.fn(),
  signedOut: false,
}));

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('@/server/session', () => ({
  getRealSession: async () => ({ session: m.session }),
  getViewer: async () =>
    m.signedOut
      ? null
      : {
          id: m.session.accountId,
          role: m.session.role,
          status: 'active',
          mfaPending: m.mfaPending,
        },
}));
vi.mock('@/server/demo', () => ({ isDemoMode: () => m.demo }));
vi.mock('@/server/realAuth', () => ({ realAuthEnabled: () => true }));
vi.mock('@/server/db/client', () => ({ db: () => ({}) }));
vi.mock('@/server/bookFormTokens', async (orig) => ({
  ...(await orig<object>()),
  bookRevisionsInstalled: async () => m.installed,
}));
vi.mock('@/server/books', async (orig) => ({
  ...(await orig<object>()),
  createChapterBook: m.createChapterBook,
  startChapter: m.startChapter,
  finishChapter: m.finishChapter,
  discardChapter: m.discardChapter,
  archiveChapter: m.archiveChapter,
  setBookStatus: m.setBookStatus,
}));
vi.mock('@/server/conceptDiagramOversight', async (orig) => ({
  ...(await orig<object>()),
  takeDownDiagram: m.takeDownDiagram,
  restoreDiagram: m.restoreDiagram,
  auditOversightRefusal: m.auditOversightRefusal,
}));

const {
  createChapterBookAction,
  startChapterAction,
  finishChapterAction,
  publishAfterChaptersAction,
  discardChapterAction,
  archiveChapterAction,
  publishBookAction,
} = await import('@/app/parent/content/actions');
const { takeDownAction, restoreAction } = await import('@/app/admin/diagrams/actions');

const BOOK = '00000000-0000-4000-8000-0000000000aa';
const CHAPTER = '00000000-0000-4000-8000-0000000000bb';
const DIAGRAM = '00000000-0000-4000-8000-0000000000cc';
const ME = m.session.accountId;
const tok = (kind: BookFormKind, revision: string | null, o: { bookId?: string; parentId?: string } = {}) =>
  makeBookFormToken({ kind, bookId: o.bookId ?? BOOK, parentId: o.parentId ?? ME, revision });
const revisionOf = (chain: string) => {
  const r = readBookFormToken(chain, { kind: 'upload', bookId: BOOK, parentId: ME });
  if (!r.ok) throw new Error('the returned chain token is not a valid upload token for this book and parent');
  return r.revision;
};
const input = { number: 1, title: 'Sample chapter', description: '', origin: 'typed' as const };
const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.append(k, v);
  return fd;
};
/** The mocked server step: records the revision it "made" on the object it was given. */
const madeRevision =
  (next: string, result: object) =>
  (...args: unknown[]) => {
    (args[args.length - 1] as { next?: string }).next = next;
    return Promise.resolve(result);
  };

beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});
beforeEach(() => {
  vi.clearAllMocks();
  m.session = { ...m.session, role: 'parent' };
  m.mfaPending = false;
  m.demo = false;
  m.installed = true;
  m.signedOut = false;
});

describe('Q1: protected book changes fail closed without the revision table', () => {
  it('a form token that carries no revision is refused before the server function is called', async () => {
    expect(await publishBookAction(BOOK, true, tok('publish', null))).toEqual({
      ok: false,
      message: BOOK_CHANGES_UNAVAILABLE,
    });
    const r = await archiveChapterAction(
      {},
      form({ bookId: BOOK, chapterId: CHAPTER, formToken: tok('chapter_archive', null) }),
    );
    expect(r).toMatchObject({ error: BOOK_CHANGES_UNAVAILABLE });
    expect(m.setBookStatus).not.toHaveBeenCalled();
    expect(m.archiveChapter).not.toHaveBeenCalled();
    expect(m.revalidatePath).not.toHaveBeenCalled();
  });
  it('the upload steps refuse a chain token that carries no revision', async () => {
    const none = tok('upload', null);
    expect(await startChapterAction(BOOK, input, none)).toEqual({
      ok: false,
      message: BOOK_CHANGES_UNAVAILABLE,
      stale: true,
    });
    expect(await finishChapterAction(BOOK, CHAPTER, [], none)).toEqual({
      ok: false,
      message: BOOK_CHANGES_UNAVAILABLE,
      stale: true,
    });
    expect(await publishAfterChaptersAction(BOOK, none)).toEqual({
      ok: false,
      message: BOOK_CHANGES_UNAVAILABLE,
      stale: true,
    });
    for (const f of [m.startChapter, m.finishChapter, m.setBookStatus]) expect(f).not.toHaveBeenCalled();
  });
  it('a new chapter-by-chapter book is not started when its later steps could not run', async () => {
    m.installed = false;
    expect(await createChapterBookAction({ title: 'Sample', subject: 'science', childIds: [] })).toEqual({
      ok: false,
      message: BOOK_CHANGES_UNAVAILABLE,
    });
    expect(m.createChapterBook).not.toHaveBeenCalled();
  });
});

describe('Q2: the upload continuation chain', () => {
  it('creating the book starts the chain at revision 0', async () => {
    m.createChapterBook.mockResolvedValue({ ok: true, id: BOOK });
    const r = await createChapterBookAction({ title: 'Sample', subject: 'science', childIds: [] });
    if (!r.ok) throw new Error('refused');
    expect(revisionOf(r.chain)).toBe('0');
  });
  it('start: passes the token revision to the server and returns a token for the revision that step made', async () => {
    m.startChapter.mockImplementation(madeRevision('8', { ok: true, chapterId: CHAPTER }));
    const r = await startChapterAction(BOOK, input, tok('upload', '7'));
    if (!r.ok) throw new Error('refused');
    expect(m.startChapter.mock.calls[0]![5]).toMatchObject({ revision: '7' });
    expect(revisionOf(r.chain)).toBe('8');
  });
  it('finish: returns a token for the revision that step made (not the one it was given)', async () => {
    m.finishChapter.mockImplementation(madeRevision('9', { ok: true }));
    const r = await finishChapterAction(BOOK, CHAPTER, ['f'], tok('upload', '8'));
    if (!r.ok) throw new Error('refused');
    expect(m.finishChapter.mock.calls[0]![5]).toMatchObject({ revision: '8', bookId: BOOK });
    expect(revisionOf(r.chain)).toBe('9');
  });
  it('publish: the last link passes the chain revision to the server', async () => {
    m.setBookStatus.mockResolvedValue({ ok: true });
    expect(await publishAfterChaptersAction(BOOK, tok('upload', '9'))).toEqual({ ok: true });
    expect(m.setBookStatus.mock.calls[0]![2]).toEqual(BOOK);
    expect(m.setBookStatus.mock.calls[0]![3]).toEqual({ publish: true });
    expect(m.setBookStatus.mock.calls[0]![5]).toMatchObject({ revision: '9' });
  });
  it("a 'stale' outcome from any step: the stale message, flagged, no new token, nothing revalidated", async () => {
    const STALE = { ok: false, reason: 'stale' };
    const refused = { ok: false, message: STALE_FORM_MESSAGE, stale: true };
    m.startChapter.mockResolvedValue(STALE);
    m.finishChapter.mockResolvedValue(STALE);
    m.setBookStatus.mockResolvedValue(STALE);
    expect(await startChapterAction(BOOK, input, tok('upload', '1'))).toEqual(refused);
    expect(await finishChapterAction(BOOK, CHAPTER, ['f'], tok('upload', '1'))).toEqual(refused);
    expect(await publishAfterChaptersAction(BOOK, tok('upload', '1'))).toEqual(refused);
    expect(m.revalidatePath).not.toHaveBeenCalled();
  });
  it.each([
    ['missing', undefined],
    ['a token of another form kind', 'KIND'],
    ['a token for another book', 'BOOK'],
    ['a token issued to another parent', 'PARENT'],
    ['a tampered token', 'TAMPER'],
    ['an expired token', 'OLD'],
  ])('%s chain token is refused before the server function is called', async (_, which) => {
    const other = '00000000-0000-4000-8000-0000000000dd';
    const chain =
      which === undefined
        ? undefined
        : which === 'KIND'
          ? tok('publish', '1')
          : which === 'BOOK'
            ? tok('upload', '1', { bookId: other })
            : which === 'PARENT'
              ? tok('upload', '1', { parentId: other })
              : which === 'TAMPER'
                ? tok('upload', '1').replace('.1.', '.2.')
                : makeBookFormToken(
                    { kind: 'upload', bookId: BOOK, parentId: ME, revision: '1' },
                    new Date(Date.now() - 12 * 60 * 60 * 1000 - 1000),
                  );
    const refused = { ok: false, message: STALE_FORM_MESSAGE, stale: true };
    expect(await startChapterAction(BOOK, input, chain)).toEqual(refused);
    expect(await finishChapterAction(BOOK, CHAPTER, ['f'], chain)).toEqual(refused);
    expect(await publishAfterChaptersAction(BOOK, chain)).toEqual(refused);
    for (const f of [m.startChapter, m.finishChapter, m.setBookStatus]) expect(f).not.toHaveBeenCalled();
  });
  it('Q5: a token one minute short of 12 hours old is still accepted', async () => {
    m.setBookStatus.mockResolvedValue({ ok: true });
    const chain = makeBookFormToken(
      { kind: 'upload', bookId: BOOK, parentId: ME, revision: '1' },
      new Date(Date.now() - 12 * 60 * 60 * 1000 + 60_000),
    );
    expect(await publishAfterChaptersAction(BOOK, chain)).toEqual({ ok: true });
  });
});

describe('L-1 and L-2 messages', () => {
  it('L-1: discarding an unfinished chapter that has a diagram tells the parent it was kept', async () => {
    m.discardChapter.mockResolvedValue({ ok: false, reason: 'has_diagram' });
    expect(await discardChapterAction(CHAPTER)).toEqual({
      ok: false,
      message: 'This unfinished chapter has a concept diagram, so it was kept. Discard the diagram first.',
    });
  });
  it.each([
    ['diagrams', 'Nothing was changed: this chapter has a concept diagram, so it cannot be archived.'],
    ['lessons', 'Nothing was changed: this chapter is part of a lesson, so it cannot be archived.'],
    ['shares', 'Nothing was changed: this chapter was shared for a lesson, so it cannot be archived.'],
    ['homework', 'Nothing was changed: this chapter is used in homework, so it cannot be archived.'],
  ])('L-2: archive refused because of %s: says so, names nobody, reports nothing as saved', async (use, text) => {
    m.archiveChapter.mockResolvedValue({ ok: false, reason: 'in_use', use });
    const r = await archiveChapterAction(
      {},
      form({ bookId: BOOK, chapterId: CHAPTER, formToken: tok('chapter_archive', '4') }),
    );
    expect(r).toMatchObject({ error: text });
    expect(r).not.toHaveProperty('notice');
    expect(m.revalidatePath).not.toHaveBeenCalled();
  });
});

describe('oversight actions', () => {
  const fd = () => form({ diagramId: DIAGRAM, chapterId: CHAPTER, reason: 'A sample reason for the record' });
  const DENIED = 'You may not do this. Nothing was changed.';
  it.each(['parent', 'teacher', 'student'])(
    'a %s is refused before the server function is called, and each attempt is recorded as denied',
    async (role) => {
      m.session = { ...m.session, role };
      expect(await takeDownAction({}, fd())).toMatchObject({ error: DENIED });
      expect(await restoreAction({}, fd())).toMatchObject({ error: DENIED });
      expect(m.takeDownDiagram).not.toHaveBeenCalled();
      expect(m.restoreDiagram).not.toHaveBeenCalled();
      expect(m.auditOversightRefusal.mock.calls).toEqual([
        [{}, 'CONCEPT_DIAGRAM_TAKEN_DOWN', ME, 'role', { diagramId: DIAGRAM }],
        [{}, 'CONCEPT_DIAGRAM_RESTORED', ME, 'role', { diagramId: DIAGRAM }],
      ]);
    },
  );
  it('an admin who has not finished two-step sign-in is refused, and the attempt is recorded', async () => {
    m.session = { ...m.session, role: 'admin' };
    m.mfaPending = true;
    expect(await takeDownAction({}, fd())).toMatchObject({ error: DENIED });
    expect(m.takeDownDiagram).not.toHaveBeenCalled();
    expect(m.auditOversightRefusal.mock.calls).toEqual([
      [{}, 'CONCEPT_DIAGRAM_TAKEN_DOWN', ME, 'security_check', { diagramId: DIAGRAM }],
    ]);
  });
  it('a signed-out submission is refused and recorded with no actor; a malformed version id is recorded as invalid', async () => {
    m.signedOut = true;
    expect(
      await restoreAction({}, form({ diagramId: 'x; DROP', chapterId: CHAPTER, reason: 'whatever' })),
    ).toMatchObject({
      error: DENIED,
    });
    expect(m.restoreDiagram).not.toHaveBeenCalled();
    expect(m.auditOversightRefusal.mock.calls).toEqual([
      [{}, 'CONCEPT_DIAGRAM_RESTORED', null, 'signed_out', { diagramId: 'invalid' }],
    ]);
  });
  it('sample-data mode: refused; there is no database there, so nothing can be changed or recorded', async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.demo = true;
    expect(await takeDownAction({}, fd())).toMatchObject({ error: DENIED });
    expect(m.takeDownDiagram).not.toHaveBeenCalled();
    expect(m.auditOversightRefusal).not.toHaveBeenCalled();
  });
  it('an attempt that reaches the server function is audited there, not twice', async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.takeDownDiagram.mockResolvedValue({ ok: false, reason: 'already_down' });
    await takeDownAction({}, fd());
    expect(m.auditOversightRefusal).not.toHaveBeenCalled();
  });
  it('an admin reaches the server function, which decides (permission is checked there, in the database)', async () => {
    m.session = { ...m.session, role: 'admin' };
    m.takeDownDiagram.mockResolvedValue({ ok: false, reason: 'denied' });
    expect(await takeDownAction({}, fd())).toMatchObject({ error: DENIED });
    expect(m.takeDownDiagram).toHaveBeenCalledWith({}, ME, DIAGRAM, 'A sample reason for the record');
    expect(m.revalidatePath).not.toHaveBeenCalled();
  });
  it.each([
    ['reason', 'Give a reason of 10 to 500 characters. Nothing was changed.'],
    ['already_down', 'This version is already taken down.'],
    ['not_found', 'This version could not be found. Nothing was changed.'],
  ])("take down refused with '%s'", async (reason, text) => {
    m.session = { ...m.session, role: 'superadmin' };
    m.takeDownDiagram.mockResolvedValue({ ok: false, reason });
    expect(await takeDownAction({}, fd())).toMatchObject({ error: text });
    expect(m.revalidatePath).not.toHaveBeenCalled();
  });
  it('take down and restore: success says nothing was deleted, and refreshes the oversight pages', async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.takeDownDiagram.mockResolvedValue({ ok: true });
    m.restoreDiagram.mockResolvedValue({ ok: true });
    expect(await takeDownAction({}, fd())).toMatchObject({
      notice: 'Taken down. Readers can no longer see this version. Nothing was deleted.',
    });
    expect(await restoreAction({}, fd())).toMatchObject({
      notice: 'Restored. Readers who had this version can see it again.',
    });
    expect(m.revalidatePath).toHaveBeenCalledWith(`/admin/diagrams/${CHAPTER}`);
    expect(m.revalidatePath).toHaveBeenCalledWith('/admin/diagrams');
  });
  it("restore refused with 'not_down'", async () => {
    m.session = { ...m.session, role: 'superadmin' };
    m.restoreDiagram.mockResolvedValue({ ok: false, reason: 'not_down' });
    expect(await restoreAction({}, fd())).toMatchObject({ error: 'This version is not taken down.' });
  });
});
