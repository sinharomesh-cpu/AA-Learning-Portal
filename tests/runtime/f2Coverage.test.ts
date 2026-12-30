import postgres from 'postgres';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';

/**
 * F2-06 coverage (BA review 29 Dec 2026 §5): a database created by a test the ordinary way (through the
 * routed `postgres` client, like tests/db freshDatabase) gets the harness, and in the F-2 run
 * (AA_RUNTIME_F2=on) the F-2 correction too. Both modes assert the real state, so the test never skips:
 * since 0045 (F-2 rev 2, validation branch) only the 7 kept functions have no fixed path, and PUBLIC has no TEMP.
 */
const base = inject('databaseUrl');
const name = `aa_f2cov_${randomBytes(4).toString('hex')}`;
const admin = postgres(base, { max: 1, onnotice: () => {} });
let db: ReturnType<typeof postgres> | undefined;
const on = process.env.AA_RUNTIME_F2 === 'on';

afterAll(async () => {
  await db?.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});

describe('F2-06 F-2 reaches every database the tests create', () => {
  it(`a freshly created and migrated test database is ${on ? 'corrected' : 'not corrected (F-2 off)'}`, async () => {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const u = new URL(base);
    u.pathname = `/${name}`;
    db = postgres(u.toString(), { max: 1, onnotice: () => {} });
    await migrate(db);
    const [r] = await db<Array<{ unfixed: number; total: number; temp: boolean }>>`
      SELECT count(*) FILTER (WHERE p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))::int AS unfixed,
             count(*)::int AS total,
             has_database_privilege('public', current_database(), 'TEMPORARY') AS temp
      FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql') AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`;
    // F-2 rev 2 validation branch: migration 0045 is in every migrated database, so the 7 inlined table-free
    // functions are the only ones without a fixed path and PUBLIC has no TEMP. The F-2 run additionally applies
    // the rev 1 draft on top (stress), which fixes those 7 as well.
    expect(r!.total).toBeGreaterThanOrEqual(84);
    expect(r!.unfixed).toBe(on ? 0 : 7);
    expect(r!.temp).toBe(false);
  });
});
