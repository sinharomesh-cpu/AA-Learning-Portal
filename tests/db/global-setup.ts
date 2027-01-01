import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../scripts/db-migrate.mjs';

/** Creates a throwaway database for this run and points DATABASE_URL at it. */
export default async function setup(project: TestProject) {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('Set DATABASE_URL to a Postgres admin connection to run the database tests.');
  const name = `aa_test_${randomBytes(6).toString('hex')}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  // DB-ROLE-2 test hook (migration 0042): fixed-date suites pass times far from the real clock, so the test
  // admin role carries a wide clock tolerance that 0042 copies into aa_security.settings when it runs as this
  // role. Production migrations never have it (tolerance 5 minutes there); the runtime role cannot change it.
  await admin.unsafe(`ALTER ROLE CURRENT_USER SET aa.test_clock_tolerance = '200 years'`);
  await admin.unsafe(`CREATE DATABASE ${name}`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const testUrl = url.toString();
  const sql = postgres(testUrl, { max: 1, onnotice: () => {} });
  await migrate(sql);
  await sql.end();
  project.provide('databaseUrl', testUrl);

  return async () => {
    // Opt-in, local evidence only: keep the database this run filled (through the application's own
    // code paths) under a fixed name, as a representative existing-schema database for migration
    // rehearsals. Unset (the default, and in CI) the database is dropped as before.
    const keep = process.env.AA_KEEP_TEST_DB_AS;
    if (keep && /^[a-z][a-z0-9_]{2,40}$/.test(keep)) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${keep} WITH (FORCE)`);
      await admin.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
      );
      await admin.unsafe(`ALTER DATABASE ${name} RENAME TO ${keep}`);
    } else {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    await admin.end();
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}
