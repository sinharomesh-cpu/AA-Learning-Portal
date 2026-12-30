import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, type Pg } from './concurrency';
import { uniq } from './helpers';

/**
 * F-2 rev 2 (PO-25, VALIDATION ONLY; migration 0045 has a provisional number and is not approved for TEST,
 * shared or production). Throw-away database, synthetic values only.
 * F2R-01 coverage: every public SQL / PL/pgSQL function has a fixed path except the 7 inlined table-free ones.
 * F2R-02 PUBLIC has no TEMP: an ordinary role cannot create a temporary table.
 * F2R-03 a temporary table can no longer shadow a real one inside a fixed-path function (and could before).
 * F2R-04 a temporary type cannot break the kept functions (and could before, for valid_subjects).
 * F2R-05 the 6 kept functions that PostgreSQL inlined before F-2 are still inlined (finding F2-P1).
 * F2R-06 the rollback restores the earlier state exactly and 0045 can be applied again.
 */
const KEEP = [
  'concept_diagram_limits()',
  'lessons_in_slot(jsonb,timestamp with time zone,integer)',
  'lessons_kept_window_ok(timestamp with time zone,timestamp with time zone,timestamp with time zone)',
  'lessons_local_minute(timestamp with time zone,text)',
  'lessons_local_weekday(timestamp with time zone,text)',
  'valid_question_type(text)',
  'valid_subjects(text[])',
];
const FORWARD = 'db/migrations/0045_f2_search_path.sql';
const ROLLBACK = 'db/drafts/0045_f2_search_path_rollback.PROPOSED.sql';
const SLOT = `'{"weekday": 2, "start": 600, "end": 720, "timeZone": "Asia/Kolkata"}'::jsonb`;

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  db = await freshDatabase('aa_f2r2');
  sql = db.sql;
}, 120_000);
afterAll(() => db?.drop());

const unfixed = async () =>
  (
    await sql<Array<{ sig: string }>>`
      SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql') AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
      ORDER BY 1`
  ).map((r) => r.sig);
const state = async () =>
  sql<Array<{ sig: string; src: string; cfg: string | null }>>`
    SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS src, array_to_string(p.proconfig, ';') AS cfg
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`;
const tempPublic = async () =>
  (await sql<Array<{ t: boolean }>>`SELECT has_database_privilege('public', current_database(), 'TEMPORARY') AS t`)[0]!
    .t;
/** Runs `body` in a transaction that is always rolled back (temporary objects never outlive the check). */
async function inRolledBack<T>(body: (tx: Pg) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await sql
    .begin(async (tx) => {
      out = await body(tx as unknown as Pg);
      throw new Error('rollback');
    })
    .catch((e: Error) => {
      if (e.message !== 'rollback') throw e;
    });
  return out as T;
}
/** F2R-03 probe: a temporary guardian link (and account) for two made-up ids, then the real check. */
const shadowedGuardianCheck = () =>
  inRolledBack(async (tx) => {
    const parent = '00000000-0000-4000-8000-0000000000a1';
    const child = '00000000-0000-4000-8000-0000000000b2';
    await tx.unsafe(`CREATE TEMP TABLE guardian_links (parent_id uuid, student_id uuid, status text)`);
    await tx.unsafe(`CREATE TEMP TABLE accounts (id uuid, role text, status text)`);
    await tx.unsafe(`INSERT INTO guardian_links VALUES ('${parent}', '${child}', 'active')`);
    await tx.unsafe(`INSERT INTO accounts VALUES ('${parent}', 'parent', 'active')`);
    const [r] = await tx.unsafe<Array<{ ok: boolean }>>(
      `SELECT material_requests_parent_ok('${parent}', '${child}') AS ok`,
    );
    return r!.ok;
  });
/** F2R-04 probe: a temporary table named "text" (it brings a type pg_temp.text), then the kept functions. */
const shadowedTypeCheck = () =>
  inRolledBack(async (tx) => {
    await tx.unsafe(`CREATE TEMP TABLE text (x int)`);
    const [r] = await tx.unsafe<Array<{ a: boolean; b: boolean; c: boolean }>>(
      `SELECT valid_subjects(ARRAY['maths']) AS a, valid_question_type('essay') AS b,
              lessons_in_slot(${SLOT}, '2026-12-29T05:00:00Z', 60) AS c`,
    );
    return r!;
  });

// With AA_RUNTIME_F2=on the harness applies the rev 1 draft on top of every database, which changes the very
// state measured here (it fixes the path on the 7 kept functions too); this file measures rev 2 alone.
describe.skipIf(process.env.AA_RUNTIME_F2 === 'on')('F-2 rev 2 (0045, validation only)', () => {
  it('F2R-01 every public SQL / PL/pgSQL function has a fixed path except the 7 inlined table-free ones', async () => {
    expect(await unfixed()).toEqual([...KEEP].sort());
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM aa_security.f2_applied`;
    expect(n).toBe(77);
    // Only the owner may read the record of what 0045 changed.
    const [{ pub }] = await sql<[{ pub: boolean }]>`
      SELECT has_table_privilege('public', 'aa_security.f2_applied', 'SELECT') AS pub`;
    expect(pub).toBe(false);
  });

  it('F2R-02 PUBLIC has no TEMP: an ordinary role cannot create a temporary table', async () => {
    expect(await tempPublic()).toBe(false);
    const role = `aa_f2probe_${uniq()}`;
    await sql.unsafe(`CREATE ROLE ${role} NOLOGIN`);
    try {
      await expect(
        inRolledBack(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          await tx.unsafe(`CREATE TEMP TABLE probe (x int)`);
        }),
      ).rejects.toThrow(/permission denied to create temporary tables/);
    } finally {
      await sql.unsafe(`DROP ROLE ${role}`);
    }
  });

  it('F2R-03 a temporary table cannot shadow a real one inside a fixed-path function', async () => {
    // Even a role that still has TEMP (here the owner) is not misled: the real guardian_links has no such row.
    expect(await shadowedGuardianCheck()).toBe(false);
  });

  it('F2R-04 a temporary type cannot break the kept (unfixed) functions', async () => {
    expect(await shadowedTypeCheck()).toEqual({ a: true, b: false, c: true });
  });

  it('F2R-05 the 6 inlinable kept functions are still inlined (no function call left in the plan)', async () => {
    const plan = async (q: string) =>
      (await sql.unsafe<Array<{ 'QUERY PLAN': string }>>(`EXPLAIN (VERBOSE, COSTS OFF) ${q}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const G = `FROM generate_series(timestamptz '2026-12-29T00:00Z', timestamptz '2026-12-30T00:00Z', interval '1 hour') g`;
    const cases: Array<[string, string]> = [
      ['lessons_in_slot', `SELECT lessons_in_slot(${SLOT}, g, 60) ${G}`],
      ['lessons_local_minute', `SELECT lessons_local_minute(g, 'Asia/Kolkata') ${G}`],
      ['lessons_local_weekday', `SELECT lessons_local_weekday(g, 'Asia/Kolkata') ${G}`],
      ['valid_question_type', `SELECT valid_question_type(g::text) ${G}`],
      ['valid_subjects', `SELECT valid_subjects(ARRAY[g::text]) ${G}`],
      ['concept_diagram_limits', `SELECT l.max_nodes FROM concept_diagram_limits() l`],
    ];
    for (const [fn, q] of cases) expect(await plan(q), fn).not.toContain(`${fn}(`);
    // lessons_kept_window_ok is table-free but was never inlined (declared IMMUTABLE, its timestamptz + interval
    // is only STABLE, so the planner keeps the call); F-2 changes nothing for it (benchmark 29 Dec 2026).
    expect(await plan(`SELECT lessons_kept_window_ok(g, g + interval '1 hour', now()) ${G}`)).toContain(
      'lessons_kept_window_ok(',
    );
    // Control: a fixed-path function is not inlined (so the check above can tell the difference).
    expect(await plan(`SELECT material_requests_parent_ok(gen_random_uuid(), gen_random_uuid()) ${G}`)).toContain(
      'material_requests_parent_ok(',
    );
  });

  it('F2R-06 the rollback restores the earlier state exactly (risk re-opened) and 0045 applies again', async () => {
    const after = await state();
    const [rec] = await sql<Array<{ checksum: string }>>`
      SELECT checksum FROM schema_migrations WHERE name = '0045_f2_search_path.sql'`;
    await sql.begin((tx) => tx.unsafe(readFileSync(ROLLBACK)));
    expect(await unfixed()).toHaveLength(84);
    expect(await tempPublic()).toBe(true);
    expect(await sql`SELECT 1 FROM pg_class WHERE oid = to_regclass('aa_security.f2_applied')`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM schema_migrations WHERE name = '0045_f2_search_path.sql'`).toHaveLength(0);
    // Without F-2 both shadowing probes succeed: the tests above would detect a missing correction.
    expect(await shadowedGuardianCheck()).toBe(true);
    await expect(shadowedTypeCheck()).rejects.toThrow();

    await sql.begin((tx) => tx.unsafe(readFileSync(FORWARD)));
    await sql`INSERT INTO schema_migrations (name, checksum) VALUES ('0045_f2_search_path.sql', ${rec!.checksum})`;
    expect(await state()).toEqual(after);
    expect(await tempPublic()).toBe(false);
  });
});

const files = new Map<string, string>();
beforeAll(async () => {
  for (const f of [FORWARD, ROLLBACK]) files.set(f, await readFile(f, 'utf8'));
});
const readFileSync = (f: string) => files.get(f)!;
