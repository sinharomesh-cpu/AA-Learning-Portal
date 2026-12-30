-- PROPOSED ROLLBACK for 0045_f2_search_path.sql (F-2 rev 2; NOT APPROVED). Re-opens the F-2 risk: emergencies only.
-- Resets the path on exactly the functions 0045 changed (aa_security.f2_applied), restores the two original
-- function bodies, restores PUBLIC's default TEMP privilege and removes the migration record. The RD-1
-- fingerprints in src/server/conceptDiagramSchemaExpected.ts must be rolled back with the application release.
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT fn FROM aa_security.f2_applied LOOP
    IF to_regprocedure(f.fn) IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION %s RESET search_path', to_regprocedure(f.fn));
    END IF;
  END LOOP;
  EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO PUBLIC', current_database());
END $$;
DROP TABLE aa_security.f2_applied;

CREATE OR REPLACE FUNCTION public.valid_subjects(subjects text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT subjects <@ ARRAY['maths', 'science', 'sst', 'english', 'hindi', 'it']::text[]
$$;

CREATE OR REPLACE FUNCTION public.lessons_in_slot(p_slot jsonb, p_start timestamptz, p_minutes int) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_slot IS NOT NULL
     AND lessons_local_weekday(p_start, p_slot->>'timeZone') = (p_slot->>'weekday')::int
     AND (p_slot->>'start')::int <= lessons_local_minute(p_start, p_slot->>'timeZone')
     AND lessons_local_minute(p_start, p_slot->>'timeZone') + p_minutes <= (p_slot->>'end')::int
$$;

DELETE FROM schema_migrations WHERE name = '0045_f2_search_path.sql';
