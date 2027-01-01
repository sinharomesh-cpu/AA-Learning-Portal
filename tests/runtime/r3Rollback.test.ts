import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';

/**
 * R-3 rollback of 0043 (PROPOSED, G-0043 prerequisite). Two fresh databases: A migrated to 0043 then rolled back,
 * B migrated only to 0042. After the rollback A's aa_security schema (functions with their definitions and
 * grants, tables) must equal B's exactly, and re-applying 0043 must work.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
const ROLLBACK = 'db/drafts/0043_r3_rollback.PROPOSED.sql';
let admin: Pg, a: Pg, b: Pg, dbA: string, dbB: string, dir42: string;

const open = (name: string) => {
  const u = new URL(inject('databaseUrl'));
  u.pathname = `/${name}`;
  return pg(u.toString(), { max: 1, onnotice: () => {} });
};

beforeAll(async () => {
  admin = pg(inject('databaseUrl'), { max: 1, onnotice: () => {} });
  const tag = randomBytes(4).toString('hex');
  dbA = `aa_rb43a_${tag}`;
  dbB = `aa_rb43b_${tag}`;
  await admin.unsafe(`CREATE DATABASE ${dbA}`);
  await admin.unsafe(`CREATE DATABASE ${dbB}`);
  a = open(dbA);
  b = open(dbB);
  dir42 = await mkdtemp(join(tmpdir(), 'mig42-'));
  await cp('db/migrations', dir42, {
    recursive: true,
    filter: (src) => !/0043_r3_admin_enrolment_window\.sql$/.test(src),
  });
  await migrate(a);
  await migrate(b, { dir: dir42 });
}, 180_000);

afterAll(async () => {
  await a?.end();
  await b?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbA} WITH (FORCE)`);
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbB} WITH (FORCE)`);
  await admin?.end();
  if (dir42) await rm(dir42, { recursive: true, force: true });
});

const shape = async (db: Pg) => ({
  functions: await db<{ sig: string; def: string; acl: string | null; secdef: boolean }[]>`
    SELECT p.oid::regprocedure::text AS sig, pg_get_functiondef(p.oid) AS def,
           p.proacl::text AS acl, p.prosecdef AS secdef
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'aa_security' ORDER BY 1`,
  tables: await db<{ t: string }[]>`
    SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'aa_security' AND c.relkind = 'r' ORDER BY 1`,
});

describe('R-3 0043 rollback (PROPOSED)', () => {
  it('RB43-01 restores the 0042 aa_security schema exactly (functions, bodies, grants, tables) and removes the record', async () => {
    const [acc] = await a<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('admin', 'active', 'rb43@example.com', 'RB43')
      RETURNING id`;
    await a`INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_at, expires_at)
            VALUES (${acc!.id}, 'password_set', now(), now() + interval '24 hours')`;
    const before = await shape(a);
    expect(before.tables.map((r) => r.t)).toContain('enrolment_windows');

    await a.begin((tx) => tx.unsafe(ROLLBACK_SQL));

    const after = await shape(a);
    const ref = await shape(b);
    expect(after.tables).toEqual(ref.tables);
    expect(after.functions.map((f) => f.sig)).toEqual(ref.functions.map((f) => f.sig));
    expect(after.functions).toEqual(ref.functions);
    expect(await a`SELECT 1 FROM schema_migrations WHERE name LIKE '0043_%'`).toHaveLength(0);
    expect(await a`SELECT 1 FROM accounts WHERE id = ${acc!.id}`).toHaveLength(1);
  });

  it('RB43-02 0043 re-applies cleanly after the rollback', async () => {
    await migrate(a);
    const names = (await shape(a)).functions.map((f) => f.sig);
    expect(names.some((s) => s.startsWith('aa_security.superadmin_replace_lost_factor('))).toBe(true);
    expect(await a`SELECT 1 FROM schema_migrations WHERE name LIKE '0043_%'`).toHaveLength(1);
  });

  it('RB43-03 is atomic: if any statement fails nothing is rolled back', async () => {
    const before = await shape(a);
    await expect(a.begin((tx) => tx.unsafe(`${ROLLBACK_SQL}\nSELECT 1/0;`))).rejects.toThrow(/division by zero/);
    expect(await shape(a)).toEqual(before);
  });
});

let ROLLBACK_SQL = '';
beforeAll(async () => {
  ROLLBACK_SQL = await readFile(ROLLBACK, 'utf8');
});
