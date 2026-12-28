import { defineConfig } from 'vitest/config';

/**
 * PROPOSAL evidence for E-2 Revision 4 and the DG-SAFE-4 sense restores (db/drafts). Not part of the
 * application suites: run by the separate `e2-proposal` CI job only. Each test file creates and drops its
 * own throwaway database; set DATABASE_URL to an admin connection of a throwaway server.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/proposals/e2/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
