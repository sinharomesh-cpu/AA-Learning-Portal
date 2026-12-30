import { createRequire } from 'node:module';
import { beforeAll, inject } from 'vitest';

/**
 * PO-29 / FL-1 (test-only): refresh the planner statistics of the shared test database before each test file.
 *
 * Why: the lock watch and auto_explain (CI, 30 Dec 2026) showed the FL-1 timeouts were not lock waits but one
 * statement (bookingOptions) planned from stale statistics: the planner expected 1 row where there were 168,
 * chose nested loops, and repeated an inner scan 2.4 million times (15-25 s). The shared test database grows
 * by thousands of rows within a few minutes, faster than autovacuum re-analyses it, so test timing depended on
 * when autovacuum happened to run. A production database is analysed continuously; this only makes the test
 * environment deterministic. It changes no application code and no test assertion.
 * Disable with AA_TEST_ANALYZE=off to reproduce the old behaviour.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');

beforeAll(async () => {
  if (process.env.AA_TEST_ANALYZE === 'off') return;
  const sql = pg(inject('databaseUrl'), { max: 1, onnotice: () => {} });
  try {
    await sql`ANALYZE`;
  } finally {
    await sql.end({ timeout: 1 });
  }
});
