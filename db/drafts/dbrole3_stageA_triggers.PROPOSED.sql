-- PROPOSED DB-ROLE-3 Stage A (NOT APPROVED, NOT A MIGRATION, no number). Defence in depth for the
-- authorisation-relationship tables, independent of grants: once written, the identity of a teacher link
-- or a resource share never changes. The application never changes these columns (call-site scan and full
-- runtime run, 29 Dec 2026), so no application change is needed.
-- B-4: resource_shares_linked() re-checks the teacher link only on INSERT or re-share, so moving a live
-- share to another student or resource was not checked. This trigger refuses that move.
CREATE OR REPLACE FUNCTION public.resource_shares_identity_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.resource_id, NEW.student_id, NEW.shared_at) IS DISTINCT FROM (OLD.id, OLD.resource_id, OLD.student_id, OLD.shared_at) THEN
    RAISE EXCEPTION 'a resource share cannot move to another student or resource' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS resource_shares_identity_fixed ON public.resource_shares;
CREATE TRIGGER resource_shares_identity_fixed BEFORE UPDATE ON public.resource_shares
  FOR EACH ROW EXECUTE FUNCTION public.resource_shares_identity_fixed();

CREATE OR REPLACE FUNCTION public.teacher_student_links_identity_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.teacher_id, NEW.student_id, NEW.created_by_parent_id, NEW.source, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.teacher_id, OLD.student_id, OLD.created_by_parent_id, OLD.source, OLD.created_at) THEN
    RAISE EXCEPTION 'a teacher link cannot change teacher, child, parent or origin' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS teacher_student_links_identity_fixed ON public.teacher_student_links;
CREATE TRIGGER teacher_student_links_identity_fixed BEFORE UPDATE ON public.teacher_student_links
  FOR EACH ROW EXECUTE FUNCTION public.teacher_student_links_identity_fixed();
