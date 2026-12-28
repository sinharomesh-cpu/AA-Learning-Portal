import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Performance workstream (27 Dec 2026): callers that miss the remembered RD-1 readiness answer at
 * the same moment share one schema check, instead of each running the catalog queries. The check
 * stays fail-closed and is still remembered for 30 seconds only.
 */
const m = vi.hoisted(() => ({ calls: 0, answer: true as boolean | 'throw', release: null as null | (() => void) }));
vi.mock('server-only', () => ({}));
vi.mock('@/server/conceptDiagramSchema', () => ({
  conceptDiagramSchemaMatches: async () => {
    m.calls += 1;
    await new Promise<void>((resolve) => {
      m.release = resolve;
    });
    if (m.answer === 'throw') throw new Error('catalog unavailable');
    return m.answer;
  },
}));

const { conceptDiagramsOffered } = await import('@/server/conceptDiagrams');
const sql = {} as never;
let clock = 1_000_000_000;
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  m.calls = 0;
  m.answer = true;
  m.release = null;
  clock += 120_000; // past any remembered answer (a test may remember one up to 31 s into its window)
});

describe('conceptDiagramsOffered: one check for concurrent callers', () => {
  it('three concurrent callers run the schema check once and all get its answer', async () => {
    const all = Promise.all([0, 1, 2].map(() => conceptDiagramsOffered(sql, clock)));
    await settle();
    m.release?.();
    expect(await all).toEqual([true, true, true]);
    expect(m.calls).toBe(1);
  });

  it('the answer is remembered for 30 seconds, then checked again', async () => {
    const first = conceptDiagramsOffered(sql, clock);
    await settle();
    m.release?.();
    expect(await first).toBe(true);
    expect(await conceptDiagramsOffered(sql, clock + 29_000)).toBe(true);
    expect(m.calls).toBe(1);
    m.answer = false;
    const later = conceptDiagramsOffered(sql, clock + 31_000);
    await settle();
    m.release?.();
    expect(await later).toBe(false);
    expect(m.calls).toBe(2);
  });

  it('fails closed for every concurrent caller when the check throws', async () => {
    m.answer = 'throw';
    const all = Promise.all([0, 1].map(() => conceptDiagramsOffered(sql, clock)));
    await settle();
    m.release?.();
    expect(await all).toEqual([false, false]);
    expect(m.calls).toBe(1);
  });
});
