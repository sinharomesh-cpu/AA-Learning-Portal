-- PROPOSED F-2 correction (NOT APPROVED, NOT A MIGRATION, no number). E-2 Rev 5 review, BA review 29 Dec 2026 §5.
-- Risk (demonstrated 29 Dec 2026 on a throwaway database): every SQL / PL/pgSQL function in public, including
-- 60 trigger functions that enforce authorisation rules, resolves table names through the CALLER's
-- search_path, and PostgreSQL searches pg_temp FIRST for tables. Any role with TEMP on the database (PUBLIC
-- has it by default, so aa_runtime too) can create a temporary table named e.g. guardian_links holding fake
-- rows; the trigger then reads that table and its check passes. A teacher link was created for a parent who
-- is not the child's guardian. This applies to a leaked runtime credential and to any SQL injection.
-- Correction:
--  1. Every non-extension SQL / PL/pgSQL function in public gets a fixed search_path: pg_catalog first (no
--     shadowing of built-ins), public, pg_temp LAST (temporary tables can no longer shadow real ones).
--  2. TEMP on the database is revoked from PUBLIC (nothing in the application or migrations uses temporary
--     tables: scan of src/, db/migrations/, scripts/ on 29 Dec 2026).
-- Run by the owner of the functions (the migration owner). Idempotent.
DO $$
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
END $$;
