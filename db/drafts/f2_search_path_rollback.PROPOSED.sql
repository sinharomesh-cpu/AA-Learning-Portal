-- PROPOSED ROLLBACK for f2_search_path.PROPOSED.sql (NOT APPROVED). Resets exactly the setting the forward
-- script adds and restores PUBLIC's default TEMP privilege. Re-opens the F-2 risk: for emergencies only.
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = 'public'::regnamespace AND l.lanname IN ('plpgsql', 'sql')
      AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']
  LOOP
    EXECUTE format('ALTER FUNCTION %s RESET search_path', f.sig);
  END LOOP;
  EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO PUBLIC', current_database());
END $$;
