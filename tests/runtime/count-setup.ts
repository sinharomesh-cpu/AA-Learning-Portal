import { appendFileSync } from 'node:fs';
import { afterAll, expect } from 'vitest';
import { counts } from './routedPostgres';

/** Evidence: statements each side ran, per test file (AA_RUNTIME_ROUTE_LOG, optional). */
afterAll(() => {
  const out = process.env.AA_RUNTIME_ROUTE_LOG;
  const file = expect.getState().testPath ?? 'unknown';
  if (out) appendFileSync(out, `${JSON.stringify({ file: file.split('/').slice(-2).join('/'), ...counts })}\n`);
  counts.app = 0;
  counts.appInTestTx = 0;
  counts.fixture = 0;
});
