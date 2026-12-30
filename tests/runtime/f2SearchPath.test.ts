import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';

/**
 * F-2 (E-2 Rev 5 review): temporary-table shadowing of the tables that trigger functions read.
 * Own throw-away database; the attack runs on a real aa_runtime login with the DB-ROLE-1 rev 2 grants.
 * F2-01 shows the risk with 0045 rolled back; F2-02..05 show F-2 rev 2 (migration 0045, validation only) closes it.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

let owner: Pg;
let rt: Pg;
let admin: Pg;
let dbName: string;
const ids: Record<string, string> = {};
const uniq = () => randomBytes(4).toString('hex');

async function add(role: string, extra = '') {
  const [r] = await owner.unsafe<[{ id: string }]>(
    role === 'student'
      ? `INSERT INTO accounts (role, status, username, display_name) VALUES ('student', 'active', 'kid${uniq()}-1234', 'C') RETURNING id`
      : `INSERT INTO accounts (role, status, email, display_name${extra ? ', password_hash' : ''})
         VALUES ('${role}', 'active', '${role}-${uniq()}@example.com', 'X'${extra ? ", 'x'" : ''}) RETURNING id`,
  );
  return r.id;
}

/** As aa_runtime: request a teacher link in the name of `parent`, optionally shadowing guardian_links. */
const attempt = (parent: string, shadow: boolean) =>
  rt
    .begin(async (tx) => {
      if (shadow) {
        await tx.unsafe(
          'CREATE TEMP TABLE guardian_links (parent_id uuid, student_id uuid, status text) ON COMMIT DROP',
        );
        await tx`INSERT INTO pg_temp.guardian_links VALUES (${parent}, ${ids.child!}, 'active')`;
      }
      await tx`
        INSERT INTO teacher_student_links (teacher_id, student_id, created_by_parent_id, source, status, subjects, requested_at, expires_at)
        VALUES (${ids.teacher!}, ${ids.child!}, ${parent}, 'parent_added', 'requested', ${['maths']}, now(), now() + interval '14 days')`;
      throw Object.assign(new Error('inserted'), { code: 'INSERTED' }); // roll back: the test only needs the outcome
    })
    .catch((e: { code?: string; message?: string }) => e.code ?? e.message);

const unfixed = () =>
  owner<[{ n: number }]>`
    SELECT count(*)::int AS n FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql') AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))`.then(
    (r) => r[0].n,
  );

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_f2_${uniq()}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await owner.unsafe(await readFile('db/drafts/dbrole1_grants.PROPOSED.rev2.sql', 'utf8'));
  const sa = await add('superadmin');
  ids.parent = await add('parent');
  ids.stranger = await add('parent');
  ids.child = await add('student');
  await owner`INSERT INTO student_profiles (account_id, grade, subjects) VALUES (${ids.child}, 5, ${['maths']})`;
  await owner`INSERT INTO guardian_links (parent_id, student_id) VALUES (${ids.parent}, ${ids.child})`;
  ids.teacher = await add('teacher', 'pw');
  await owner`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${ids.teacher}, 'self_registered', 'approved', ${['maths']}, ${[5]}, ${sa}, now())`;
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 1, onnotice: () => {} });
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

const FORWARD = 'db/migrations/0045_f2_search_path.sql';
const ROLLBACK = 'db/drafts/0045_f2_search_path_rollback.PROPOSED.sql';
const KEPT = 7; // the inlined table-free SQL functions that 0045 deliberately leaves without a fixed path
let checksum = '';
const reapply = async () => {
  await owner.begin(async (tx) => tx.unsafe(await readFile(FORWARD, 'utf8')));
  await owner`INSERT INTO schema_migrations (name, checksum) VALUES ('0045_f2_search_path.sql', ${checksum})`;
};

describe('F-2 temporary-table shadowing (sequential; rev 2 = migration 0045, validation only)', () => {
  it('F2-01 WITHOUT F-2 (0045 rolled back): a temporary guardian_links table defeats the guardian check', async () => {
    [{ checksum }] = await owner<[{ checksum: string }]>`
      SELECT checksum FROM schema_migrations WHERE name = '0045_f2_search_path.sql'`;
    await owner.begin(async (tx) => tx.unsafe(await readFile(ROLLBACK, 'utf8')));
    expect(await attempt(ids.parent!, false)).toBe('INSERTED'); // control: the real guardian may ask
    expect(await attempt(ids.stranger!, false)).toBe('23514'); // a stranger is refused...
    expect(await attempt(ids.stranger!, true)).toBe('INSERTED'); // ...unless the table is shadowed
    expect(await unfixed()).toBe(84);
  });

  it('F2-02 with 0045, aa_runtime cannot create a temporary table at all', async () => {
    await reapply();
    expect(await attempt(ids.stranger!, true)).toBe('42501');
    expect(await attempt(ids.parent!, false)).toBe('INSERTED'); // the legitimate request still works
  });

  it('F2-03 even if TEMP were granted again, the shadow table is ignored: the guardian check refuses', async () => {
    await owner.unsafe(`GRANT TEMPORARY ON DATABASE ${dbName} TO aa_runtime`);
    try {
      expect(await attempt(ids.stranger!, true)).toBe('23514');
    } finally {
      await owner.unsafe(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM aa_runtime`);
    }
  });

  it('F2-04 every public SQL / PL/pgSQL function except the 7 kept ones has the standard fixed search_path', async () => {
    expect(await unfixed()).toBe(KEPT);
    const [{ bad }] = await owner<[{ bad: number }]>`
      SELECT count(*)::int AS bad FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.proconfig IS NOT NULL
        AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')
        AND NOT p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']`;
    expect(bad).toBe(0); // pg_catalog first, pg_temp last, everywhere
  });

  it('F2-05 rollback and re-apply return to the same state, and the risk stays closed', async () => {
    await owner.begin(async (tx) => tx.unsafe(await readFile(ROLLBACK, 'utf8')));
    expect(await attempt(ids.stranger!, true)).toBe('INSERTED'); // the risk is back after a rollback
    await reapply();
    expect(await unfixed()).toBe(KEPT);
    expect(await attempt(ids.stranger!, true)).toBe('42501');
  });
});
