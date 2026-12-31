-- PROPOSED DB-ROLE-3 Stage B (PO-39 implementation only; NOT APPLIED to any shared database). Applied with
-- dbrole2_3b_grants.PROPOSED.sql, after dbrole2c_lock_only.PROPOSED.sql (which defines the trigger function).
-- The runtime keeps one UPDATE column on each relationship table solely to take row locks; these triggers refuse any
-- real UPDATE by aa_runtime. The 0046 functions run as the owner, so their updates pass.
DROP TRIGGER IF EXISTS teacher_student_links_lock_only ON public.teacher_student_links;
CREATE TRIGGER teacher_student_links_lock_only BEFORE UPDATE ON public.teacher_student_links
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
DROP TRIGGER IF EXISTS meeting_link_permissions_lock_only ON public.meeting_link_permissions;
CREATE TRIGGER meeting_link_permissions_lock_only BEFORE UPDATE ON public.meeting_link_permissions
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
DROP TRIGGER IF EXISTS resource_shares_lock_only ON public.resource_shares;
CREATE TRIGGER resource_shares_lock_only BEFORE UPDATE ON public.resource_shares
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
