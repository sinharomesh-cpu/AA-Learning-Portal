import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { TestProject } from 'vitest/node';
import { readFile } from 'node:fs/promises';
import { migrate } from '../../scripts/db-migrate.mjs';
import { installHarness } from './harnessDb';

const require = createRequire(import.meta.url);
const postgres = require(require.resolve('postgres')) as typeof import('postgres');

/**
 * Runtime-role run (TEST HARNESS ONLY). As tests/db/global-setup.ts, plus:
 * - refuses any server that is not a local or CI throwaway server (never TEST, shared or production);
 * - creates or resets the cluster role `aa_runtime` (LOGIN, no superuser, no inherited privileges)
 *   with a random per-run password, never printed (the DB-ROLE-2 tests log in with it; the routed
 *   pools switch to it with SET ROLE, see routedPostgres.ts);
 */
export default async function setup(project: TestProject) {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('Set DATABASE_URL to a local Postgres admin connection.');
  const host = new URL(adminUrl).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host))
    throw new Error('The runtime-role harness runs only against a local or CI throwaway server.');
  if (!process.env.AA_RUNTIME_GRANTS) throw new Error('Set AA_RUNTIME_GRANTS to the grants file under test.');

  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const password = randomBytes(18).toString('base64url');
  const [exists] = await admin`SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime'`;
  await admin.unsafe(
    `${exists ? 'ALTER' : 'CREATE'} ROLE aa_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  await admin.unsafe('REVOKE SET ON PARAMETER deadlock_timeout FROM aa_runtime'); // H-1 of the first harness, not needed
  process.env.AA_RUNTIME_PASSWORD = password;

  // DB-ROLE-2 test hook (migration 0042): fixed-date suites pass times far from the real clock, so the test
  // admin role carries a wide clock tolerance that 0042 copies into aa_security.settings when it runs as this
  // role. Production migrations never have it (tolerance 5 minutes there); the runtime role cannot change it.
  await admin.unsafe(`ALTER ROLE CURRENT_USER SET aa.test_clock_tolerance = '200 years'`);
  const name = `aa_rt_${randomBytes(6).toString('hex')}`;
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const testUrl = url.toString();
  await installHarness(adminUrl, name); // grants follow each table as the migrations create it
  const sql = postgres(testUrl, { max: 1, onnotice: () => {} });
  await migrate(sql);
  // Optional SQL applied once after the migrations (e.g. the DB-ROLE-2 functions), main database only.
  for (const f of (process.env.AA_RUNTIME_SETUP_SQL ?? '').split(',').filter(Boolean)) {
    await sql.unsafe(await readFile(f.trim(), 'utf8'));
  }
  await sql.end();
  project.provide('databaseUrl', testUrl);

  return async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    // Throw-away databases made by tests (freshDatabase) are dropped by the tests themselves.
    await admin.end();
  };
}
