import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Runtime-role run of the database suite (DB-ROLE, TEST HARNESS ONLY). The same tests as
 * vitest.db.config.mts, with `postgres` aliased to tests/runtime/routedPostgres.ts: migrations and
 * fixtures use the admin connection, every statement issued by application code (src/) runs as
 * the login role `aa_runtime` holding only the grants in AA_RUNTIME_GRANTS.
 *
 *   AA_RUNTIME_GRANTS=db/drafts/dbrole1_grants.PROPOSED.sql \
 *   DATABASE_URL=postgres://postgres:...@localhost:5432/postgres npx vitest run -c vitest.runtime.config.mts
 *
 * This is NOT the ordinary CI run (vitest.db.config.mts) and its counts are reported separately.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      {
        find: 'server-only',
        replacement: fileURLToPath(new URL('./tests/unit/stubs/server-only.ts', import.meta.url)),
      },
      { find: /^postgres$/, replacement: fileURLToPath(new URL('./tests/runtime/routedPostgres.ts', import.meta.url)) },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/runtime/**/*.test.ts', 'tests/db/**/*.test.ts'],
    globalSetup: ['./tests/runtime/global-setup.ts'],
    // PO-29 / FL-1: lock watch as in vitest.db.config.mts.
    setupFiles: [
      './tests/runtime/count-setup.ts',
      './tests/support/lockWatch.ts',
      './tests/support/analyzeBetweenFiles.ts',
    ],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
