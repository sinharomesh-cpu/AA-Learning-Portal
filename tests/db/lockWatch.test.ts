import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockWatch } from '../support/lockWatch';
import { freshDatabase, type Pg } from './concurrency';

/**
 * PO-29 / FL-1: the watcher itself. LW-01 a test held up by a row lock for longer than the limit leaves a
 * snapshot naming the waiting and the blocking session; LW-02 a quick test leaves nothing. Throw-away database.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
const saved = lockWatch.limitMs;
const lines = () => {
  try {
    return readFileSync(lockWatch.out, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { test: string; waiting: number; activity: Array<{ blocked_by: number[] }> });
  } catch {
    return [];
  }
};
beforeAll(async () => {
  lockWatch.limitMs = 400; // this file only
  db = await freshDatabase('aa_lockwatch');
  sql = db.sql;
  await sql`CREATE TABLE lw (id int PRIMARY KEY, v int)`;
  await sql`INSERT INTO lw VALUES (1, 0)`;
}, 120_000);
afterAll(async () => {
  lockWatch.limitMs = saved;
  await db?.drop();
});

describe('PO-29 lock watch', () => {
  it('LW-01 a test waiting on a lock past the limit leaves a snapshot of the waiting and blocking sessions', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = sql.begin(async (tx) => {
      await tx`UPDATE lw SET v = v + 1 WHERE id = 1`;
      await held;
    });
    await new Promise((r) => setTimeout(r, 100));
    const waiter = sql.begin((tx) => tx`UPDATE lw SET v = v + 10 WHERE id = 1`);
    await new Promise((r) => setTimeout(r, 900));
    release();
    await Promise.all([holder, waiter]);
    const mine = lines().filter((l) => l.test.startsWith('LW-01'));
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(mine[0]!.waiting).toBeGreaterThanOrEqual(1);
    expect(mine[0]!.activity.some((a) => a.blocked_by.length > 0)).toBe(true);
  });

  it('LW-02 a quick test leaves no snapshot', async () => {
    await sql`SELECT 1`;
    await new Promise((r) => setTimeout(r, 50));
    expect(lines().filter((l) => l.test.startsWith('LW-02'))).toHaveLength(0);
  });
});
