-- 0044 DB-ROLE-3 Stage A identity protection (PO-23, approved 29 Dec 2026 for TEST implementation preparation).
-- PROVISIONAL NUMBER (after 0042 and 0043, themselves provisional; RD-1D Stage 1 numbering). NOT for execution on
-- TEST or production without its separate approval gate.
-- Once written, the identity of a teacher link, a meeting-link permission or a resource share never changes,
-- even for the table owner. Closes B-2 and B-4 together with the Stage A column grants
-- (db/drafts/dbrole2_3a_grants.PROPOSED.sql). B-1 and B-3 stay OPEN (Stage B, PO-24: design only).
-- The application never changes these columns (call-site scan, 29 Dec 2026; full regression with these triggers).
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

CREATE OR REPLACE FUNCTION public.meeting_link_permissions_identity_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- granted_by may only become NULL: ON DELETE SET NULL when the granting parent's account is deleted.
  IF (NEW.id, NEW.teacher_id, NEW.student_id, NEW.granted_at) IS DISTINCT FROM (OLD.id, OLD.teacher_id, OLD.student_id, OLD.granted_at)
     OR (NEW.granted_by IS NOT NULL AND NEW.granted_by IS DISTINCT FROM OLD.granted_by) THEN
    RAISE EXCEPTION 'a meeting-link permission cannot change teacher, child or grantor' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS meeting_link_permissions_identity_fixed ON public.meeting_link_permissions;
CREATE TRIGGER meeting_link_permissions_identity_fixed BEFORE UPDATE ON public.meeting_link_permissions
  FOR EACH ROW EXECUTE FUNCTION public.meeting_link_permissions_identity_fixed();
