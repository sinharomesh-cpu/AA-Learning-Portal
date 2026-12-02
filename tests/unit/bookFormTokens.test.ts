import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BOOK_FORM_TOKEN_TTL_MS,
  makeBookFormToken,
  readBookFormToken,
  STALE_FORM_MESSAGE,
} from '@/server/bookFormTokens';

/** Rev 5 stale-form tokens: the stateless checks (signature, binding, age). Synthetic ids and secret. */
beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});

const bookId = randomUUID();
const parentId = randomUUID();
const now = new Date('2026-11-13T12:00:00Z');
const good = () => makeBookFormToken({ kind: 'children', bookId, parentId, revision: '7' }, now);
const read = (
  t: unknown,
  o: Partial<{ kind: 'children' | 'publish'; bookId: string; parentId: string }> = {},
  at = now,
) => readBookFormToken(t, { kind: 'children', bookId, parentId, ...o }, at);

describe('book form tokens', () => {
  it('a valid token returns its revision', () => {
    expect(read(good())).toEqual({ ok: true, revision: '7' });
  });
  it('the exact stale-form message', () => {
    expect(STALE_FORM_MESSAGE).toBe(
      'This book was updated elsewhere. Please refresh the page and review the latest changes before saving again.',
    );
  });
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a string', 42],
    ['malformed', 'bf1.children.x'],
    ['too long', 'a'.repeat(401)],
  ])('%s is rejected', (_l, t) => {
    expect(read(t)).toEqual({ ok: false });
  });
  it('any tampered field or signature is rejected', () => {
    const parts = good().split('.');
    for (let i = 0; i < parts.length; i += 1) {
      const p = [...parts];
      p[i] = i === 4 ? '8' : i === 5 ? String(now.getTime() + 1) : i === 6 ? `${p[i]!.slice(0, -2)}AA` : 'x';
      expect(read(p.join('.')), `field ${i}`).toEqual({ ok: false });
    }
  });
  it('wrong book, wrong parent or wrong form kind is rejected', () => {
    expect(read(good(), { bookId: randomUUID() })).toEqual({ ok: false });
    expect(read(good(), { parentId: randomUUID() })).toEqual({ ok: false });
    expect(read(good(), { kind: 'publish' })).toEqual({ ok: false });
  });
  it('an expired token, or one issued in the future, is rejected', () => {
    expect(read(good(), {}, new Date(now.getTime() + BOOK_FORM_TOKEN_TTL_MS + 1))).toEqual({ ok: false });
    expect(read(good(), {}, new Date(now.getTime() + BOOK_FORM_TOKEN_TTL_MS - 1))).toEqual({ ok: true, revision: '7' });
    expect(read(good(), {}, new Date(now.getTime() - 120_000))).toEqual({ ok: false });
  });
  it('a token signed with another secret is rejected', () => {
    const t = good();
    process.env.AUTH_SECRET = randomBytes(32).toString('hex');
    expect(read(t)).toEqual({ ok: false });
  });
  it("'none' (no revision table at issue) is carried as null", () => {
    const t = makeBookFormToken({ kind: 'children', bookId, parentId, revision: null }, now);
    expect(read(t)).toEqual({ ok: true, revision: null });
  });
});
