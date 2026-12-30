-- F-2 rev 2 (PO-25: VALIDATION ONLY, PROVISIONAL NUMBER). Not approved for execution on TEST, shared or production.
-- Risk (F-2, demonstrated 29 Dec 2026 on a throwaway database): public SQL / PL/pgSQL functions, including the
-- trigger functions that enforce authorisation rules, resolved table and type names through the CALLER's
-- search_path, where pg_temp is searched first for tables and types. A temporary table could shadow a real one.
-- Rev 2 replaces the rev 1 draft (db/drafts/f2_search_path.PROPOSED.sql), which fixed the path on every function
-- and so (F2-P1) stopped PostgreSQL inlining 7 small SQL functions (lessons_in_slot x25.8 slower on PG16) and
-- (F2-R1) changed 14 RD-1 fingerprints. Rev 2:
--  1. The 7 table-free SQL functions keep no fixed path, so they stay inlined. Their bodies are made immune to
--     shadowing instead: they read no tables, and every name a temporary object could shadow is qualified
--     (only valid_subjects names a type that is not a grammar keyword, text[]; lessons_in_slot calls two
--     functions, now schema-qualified). Functions and operators are never looked up in pg_temp.
--  2. Every other public SQL / PL/pgSQL function gets search_path = pg_catalog, public, pg_temp (pg_temp last).
--     Each one changed is recorded in aa_security.f2_applied so the rollback resets exactly those.
--  3. TEMP on the database is revoked from PUBLIC (no application code, migration or script uses temporary
--     tables: scan of src/, db/migrations/, scripts/, 29 Dec 2026).
--  4. The RD-1 schema fingerprints (src/server/conceptDiagramSchemaExpected.ts) are regenerated in the same
--     release, so the RD-1 readiness check keeps passing (F2-R1).
-- Rollback: db/drafts/0045_f2_search_path_rollback.PROPOSED.sql.

CREATE OR REPLACE FUNCTION public.valid_subjects(subjects text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT subjects <@ ARRAY['maths', 'science', 'sst', 'english', 'hindi', 'it']::pg_catalog.text[]
$$;

CREATE OR REPLACE FUNCTION public.lessons_in_slot(p_slot jsonb, p_start timestamptz, p_minutes int) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_slot IS NOT NULL
     AND public.lessons_local_weekday(p_start, p_slot->>'timeZone') = (p_slot->>'weekday')::int
     AND (p_slot->>'start')::int <= public.lessons_local_minute(p_start, p_slot->>'timeZone')
     AND public.lessons_local_minute(p_start, p_slot->>'timeZone') + p_minutes <= (p_slot->>'end')::int
$$;

CREATE TABLE aa_security.f2_applied (
  fn         text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON aa_security.f2_applied FROM PUBLIC;

DO $$
DECLARE
  f record;
  -- The inlined, table-free SQL functions (rule 1). Listed by signature; the migration fails if one is missing,
  -- so a later change to them is noticed here.
  keep constant text[] := ARRAY[
    'concept_diagram_limits()',
    'lessons_in_slot(jsonb,timestamp with time zone,integer)',
    'lessons_kept_window_ok(timestamp with time zone,timestamp with time zone,timestamp with time zone)',
    'lessons_local_minute(timestamp with time zone,text)',
    'lessons_local_weekday(timestamp with time zone,text)',
    'valid_question_type(text)',
    'valid_subjects(text[])'
  ];
  k text;
BEGIN
  FOREACH k IN ARRAY keep LOOP
    IF to_regprocedure('public.' || k) IS NULL THEN
      RAISE EXCEPTION 'F-2: expected table-free function public.% is missing', k;
    END IF;
  END LOOP;
  FOR f IN
    SELECT p.oid::regprocedure AS sig, p.oid FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql') AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
  LOOP
    CONTINUE WHEN f.oid = ANY (SELECT to_regprocedure('public.' || x)::oid FROM unnest(keep) x);
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f.sig);
    INSERT INTO aa_security.f2_applied (fn) VALUES (f.sig::text);
  END LOOP;
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END $$;
