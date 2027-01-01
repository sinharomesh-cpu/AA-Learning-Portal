import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const real = require(require.resolve('postgres')) as typeof import('postgres');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The grants file under test as single statements, each tagged with the object it applies to
 * (public.<name>), or none for schema-wide statements. Grants files are plain GRANT / REVOKE lines.
 */
export function grantStatements(): Array<{ stmt: string; obj: string | null }> {
  const file = process.env.AA_RUNTIME_GRANTS;
  if (!file) throw new Error('AA_RUNTIME_GRANTS is not set (the grants file under test).');
  const out: Array<{ stmt: string; obj: string | null }> = [];
  for (const raw of readFileSync(path.resolve(ROOT, file), 'utf8').split('\n')) {
    const line = raw.replace(/--.*$/, '').trim();
    if (!line) continue;
    if (!/^(GRANT|REVOKE)\b.*;$/i.test(line)) throw new Error(`Not a single-line GRANT/REVOKE: ${line}`);
    const m = /\bON\s+(?:TABLE\s+|SEQUENCE\s+)?(public\.[a-z0-9_]+)\b/i.exec(line);
    out.push({ stmt: line, obj: m ? m[1]!.toLowerCase() : null });
  }
  return out;
}

/**
 * Installs, in one database, the harness event trigger. After every CREATE TABLE / SEQUENCE / VIEW
 * it revokes everything from aa_runtime on the new object and applies exactly the file's statements
 * for it. A created object the file does not mention is recorded in harness_rt.unknown_objects (a
 * matrix gap if it is a real table); the tables tests create for themselves (test_*, zz_*,
 * gate_demo_lessons, tl) get DML (harness deviation H-2: test-only objects, never in production).
 */
export async function installHarness(adminUrl: string, dbName: string): Promise<void> {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  const sql = real(u.toString(), { max: 1, onnotice: () => {} });
  try {
    const stmts = grantStatements();
    await sql.unsafe(`
      CREATE SCHEMA IF NOT EXISTS harness_rt;
      REVOKE ALL ON SCHEMA harness_rt FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS harness_rt.grants (n integer PRIMARY KEY, stmt text NOT NULL, obj text);
      CREATE TABLE IF NOT EXISTS harness_rt.unknown_objects (obj text NOT NULL, at timestamptz NOT NULL DEFAULT now());
      CREATE OR REPLACE FUNCTION harness_rt.regrant() RETURNS event_trigger LANGUAGE plpgsql AS $f$
      DECLARE c record; g record;
      BEGIN
        IF current_setting('harness_rt.busy', true) = 'on' THEN RETURN; END IF;
        PERFORM set_config('harness_rt.busy', 'on', true);
        FOR c IN SELECT DISTINCT object_identity AS o, command_tag AS tag FROM pg_event_trigger_ddl_commands()
                 WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO', 'CREATE SEQUENCE', 'CREATE VIEW', 'ALTER TABLE')
                   AND schema_name = 'public' LOOP
          EXECUTE format('REVOKE ALL ON %s FROM aa_runtime', c.o);
          -- A column grant naming a column a later migration adds is applied when that ALTER TABLE runs.
          FOR g IN SELECT stmt FROM harness_rt.grants WHERE obj = c.o ORDER BY n LOOP
            BEGIN EXECUTE g.stmt; EXCEPTION WHEN undefined_column THEN NULL; END;
          END LOOP;
          IF c.tag = 'ALTER TABLE' AND (c.o LIKE 'public.test\\_%' OR c.o LIKE 'public.zz\\_%' OR c.o IN ('public.gate_demo_lessons', 'public.tl')) THEN
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO aa_runtime', c.o);
          END IF;
          IF c.tag <> 'ALTER TABLE' AND NOT EXISTS (SELECT 1 FROM harness_rt.grants WHERE obj = c.o) THEN
            INSERT INTO harness_rt.unknown_objects (obj) VALUES (c.o);
            RAISE LOG 'harness_rt: object not in the grants file: %', c.o;
            -- H-2: objects the TESTS create for themselves (fault injection, gate demos), by name.
            IF c.o LIKE 'public.test\\_%' OR c.o LIKE 'public.zz\\_%' OR c.o IN ('public.gate_demo_lessons', 'public.tl') THEN
              EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO aa_runtime', c.o);
            END IF;
          END IF;
        END LOOP;
        PERFORM set_config('harness_rt.busy', 'off', true);
      END $f$;
      DROP EVENT TRIGGER IF EXISTS harness_rt_regrant;
      CREATE EVENT TRIGGER harness_rt_regrant ON ddl_command_end EXECUTE FUNCTION harness_rt.regrant();`);
    if (process.env.AA_RUNTIME_F2 === 'on') await installF2(sql);
    await sql`DELETE FROM harness_rt.grants`;
    for (const [i, s] of stmts.entries()) await sql`INSERT INTO harness_rt.grants VALUES (${i}, ${s.stmt}, ${s.obj})`;
    // Schema-wide statements now; per-object ones for any objects that already exist.
    for (const s of stmts.filter((x) => x.obj === null)) await sql.unsafe(s.stmt);
    for (const s of stmts.filter((x) => x.obj !== null)) {
      const [exists] = await sql`SELECT to_regclass(${s.obj}) IS NOT NULL AS e`;
      if (exists?.e) await sql.unsafe(s.stmt);
    }
  } finally {
    await sql.end();
  }
}

/**
 * F-2 coverage (BA review 29 Dec 2026 §5): with AA_RUNTIME_F2=on, the PROPOSED F-2 correction is in force in
 * EVERY database the harness sees, not only the main one: TEMP is revoked from PUBLIC, every existing function
 * gets the fixed search_path, and an event trigger gives it to each function as a migration creates or
 * replaces it (CREATE OR REPLACE clears the setting, so it is re-applied each time). The end state equals
 * running db/drafts/f2_search_path.PROPOSED.sql after the migrations; in addition every migration step runs
 * with the correction already applied. Each database is recorded in AA_RUNTIME_F2_LOG when that is set.
 */
export const F2_FIX_SQL = `
  DO $f2$
  DECLARE f record;
  BEGIN
    FOR f IN
      SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql') AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
    LOOP
      EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f.sig);
    END LOOP;
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  END $f2$;`;

async function installF2(sql: ReturnType<typeof real>): Promise<void> {
  await sql.unsafe(`
    CREATE OR REPLACE FUNCTION harness_rt.f2() RETURNS event_trigger LANGUAGE plpgsql AS $f$
    DECLARE c record;
    BEGIN
      FOR c IN SELECT objid FROM pg_event_trigger_ddl_commands()
               WHERE command_tag IN ('CREATE FUNCTION', 'CREATE PROCEDURE') AND schema_name = 'public' LOOP
        IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
                   WHERE p.oid = c.objid AND l.lanname IN ('plpgsql', 'sql')
                     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
                     AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) x WHERE x LIKE 'search_path=%'))) THEN
          EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', c.objid::regprocedure);
        END IF;
      END LOOP;
    END $f$;
    DROP EVENT TRIGGER IF EXISTS harness_rt_f2;
    CREATE EVENT TRIGGER harness_rt_f2 ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION', 'CREATE PROCEDURE')
      EXECUTE FUNCTION harness_rt.f2();`);
  await sql.unsafe(F2_FIX_SQL);
  const log = process.env.AA_RUNTIME_F2_LOG;
  if (log) {
    const [db] = await sql<Array<{ d: string }>>`SELECT current_database() AS d`;
    appendFileSync(log, `${db!.d}\n`);
  }
}

/** For test files that build their own database with a direct login: the F-2 correction when AA_RUNTIME_F2=on. */
export async function applyF2IfOn(sql: { unsafe: (q: string) => PromiseLike<unknown> }, dbName: string): Promise<void> {
  if (process.env.AA_RUNTIME_F2 !== 'on') return;
  await sql.unsafe(F2_FIX_SQL);
  const log = process.env.AA_RUNTIME_F2_LOG;
  if (log) appendFileSync(log, `${dbName}\n`);
}
