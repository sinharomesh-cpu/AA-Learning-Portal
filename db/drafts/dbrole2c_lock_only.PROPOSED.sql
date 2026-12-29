-- PROPOSED DB-ROLE-2c (NOT APPROVED, NOT A MIGRATION): applied with the narrowed grants only. The runtime keeps
-- UPDATE on one column of guardian_links and book_children solely to take row locks (FOR SHARE); these triggers
-- refuse any real UPDATE by aa_runtime, so it can never re-activate a revoked guardian link.
CREATE OR REPLACE FUNCTION aa_security.refuse_runtime_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user = 'aa_runtime' THEN
    RAISE EXCEPTION '% rows are locked by the application, never updated by it', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION aa_security.refuse_runtime_update() FROM PUBLIC;
DROP TRIGGER IF EXISTS guardian_links_lock_only ON public.guardian_links;
CREATE TRIGGER guardian_links_lock_only BEFORE UPDATE ON public.guardian_links
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
DROP TRIGGER IF EXISTS book_children_lock_only ON public.book_children;
CREATE TRIGGER book_children_lock_only BEFORE UPDATE ON public.book_children
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
