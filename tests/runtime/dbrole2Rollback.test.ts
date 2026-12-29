import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/** DB-ROLE-2 rollback of 0042 (PROPOSED, stage R-A): works on a database with no sealed data; refuses otherwise. */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
const ROLLBACK = 'db/drafts/0042_db_role2_rollback.PROPOSED.sql';
let admin: Pg, owner: Pg, dbName: string;

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_rb42_${randomBytes(4).toString('hex')}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 1, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName); // F-2 coverage run (AA_RUNTIME_F2=on)
}, 120_000);
afterAll(async () => {
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});
const schemas = async () =>
  (
    await owner<
      { n: string }[]
    >`SELECT nspname AS n FROM pg_namespace WHERE nspname IN ('aa_security', 'aa_crypto') ORDER BY 1`
  ).map((r) => r.n);

describe('DB-ROLE-2 0042 rollback (R-A)', () => {
  it('RB-01 with only legacy-format data: removes aa_security and aa_crypto and the migration record; re-applying works', async () => {
    const [acc] = await owner<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('admin', 'active', 'rb@example.com', 'RB') RETURNING id`;
    await owner`INSERT INTO mfa_factors (account_id, secret_enc, confirmed_at) VALUES (${acc!.id}, ${randomBytes(60)}, now())`;
    await owner.unsafe(await readFile(ROLLBACK, 'utf8'));
    expect(await schemas()).toEqual([]);
    expect(await owner`SELECT 1 FROM schema_migrations WHERE name LIKE '0042_%'`).toHaveLength(0);
    expect(await owner`SELECT 1 FROM mfa_factors`).toHaveLength(1);
    await migrate(owner);
    expect(await schemas()).toEqual(['aa_crypto', 'aa_security']);
  });

  it('RB-02 refuses, changing nothing, once a secret is sealed with the database key', async () => {
    await owner`UPDATE mfa_factors SET secret_enc = aa_security.seal(${randomBytes(20)})`;
    await expect(owner.unsafe(await readFile(ROLLBACK, 'utf8'))).rejects.toThrow(/sealed with the database key/);
    expect(await schemas()).toEqual(['aa_crypto', 'aa_security']);
  });

  it('RB-03 refuses once the database has issued recovery codes', async () => {
    await owner`UPDATE mfa_factors SET secret_enc = ${randomBytes(60)}`;
    const [f] = await owner<{ id: string }[]>`SELECT account_id AS id FROM mfa_factors`;
    await owner`INSERT INTO recovery_codes (account_id, code_hash, created_at) VALUES (${f!.id}, ${randomBytes(32)}, now())`;
    await expect(owner.unsafe(await readFile(ROLLBACK, 'utf8'))).rejects.toThrow(/recovery codes/);
    expect(await schemas()).toEqual(['aa_crypto', 'aa_security']);
  });
});
