import { afterEach, describe, expect, it, vi } from 'vitest';
import { conflictCode, withConflictRetry } from './conflictRetry';

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

describe('withConflictRetry (BA review of proposal v5, §2)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('recognises only deadlock (40P01) and serialization failure (40001) as retryable', () => {
    expect(conflictCode(pgError('40P01'))).toBe('40P01');
    expect(conflictCode(pgError('40001'))).toBe('40001');
    for (const other of ['23505', '42501', '23514', '57014', '55P03', '25P02'])
      expect(conflictCode(pgError(other))).toBeNull();
    expect(conflictCode(new Error('no code'))).toBeNull();
    expect(conflictCode(null)).toBeNull();
  });

  it('re-runs the WHOLE operation after a conflict and returns its result', async () => {
    let calls = 0;
    const retries: Array<{ code: string; attempt: number }> = [];
    const r = await withConflictRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw pgError('40P01');
        if (calls === 2) throw pgError('40001');
        return 'done';
      },
      { baseDelayMs: 1, onRetry: (i) => retries.push(i) },
    );
    expect(r).toEqual({ ok: true, value: 'done', attempts: 3 });
    expect(calls).toBe(3);
    expect(retries).toEqual([
      { code: '40P01', attempt: 1 },
      { code: '40001', attempt: 2 },
    ]);
  });

  it('is bounded: after the last attempt it reports the conflict (and logs it) instead of swallowing it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const r = await withConflictRetry(
      async () => {
        calls += 1;
        throw pgError('40P01');
      },
      { baseDelayMs: 1, label: 'test op' },
    );
    expect(r).toEqual({ ok: false, code: '40P01', attempts: 3 });
    expect(calls).toBe(3);
    expect(log).toHaveBeenCalledWith('test op: still conflicting after 3 attempts (40P01); nothing was saved.');
  });

  it('never retries any other error: it is re-thrown at once, unchanged', async () => {
    for (const code of ['23505', '42501', '25P02']) {
      let calls = 0;
      const err = pgError(code);
      await expect(
        withConflictRetry(
          async () => {
            calls += 1;
            throw err;
          },
          { baseDelayMs: 1 },
        ),
      ).rejects.toBe(err);
      expect(calls).toBe(1);
    }
  });

  it('respects the attempt limit given', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const r = await withConflictRetry(
      async () => {
        calls += 1;
        throw pgError('40001');
      },
      { attempts: 1, baseDelayMs: 1 },
    );
    expect(r).toMatchObject({ ok: false, attempts: 1 });
    expect(calls).toBe(1);
  });
});
