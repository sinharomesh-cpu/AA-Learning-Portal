-- PROPOSED rollback of migration 0044 (DB-ROLE-3 Stage A identity triggers). Owner only. The column grants are
-- reverted by re-applying the DB-ROLE-2 grants file (dbrole2_grants.PROPOSED.sql).
DROP TRIGGER IF EXISTS resource_shares_identity_fixed ON public.resource_shares;
DROP TRIGGER IF EXISTS teacher_student_links_identity_fixed ON public.teacher_student_links;
DROP TRIGGER IF EXISTS meeting_link_permissions_identity_fixed ON public.meeting_link_permissions;
DROP FUNCTION IF EXISTS public.resource_shares_identity_fixed();
DROP FUNCTION IF EXISTS public.teacher_student_links_identity_fixed();
DROP FUNCTION IF EXISTS public.meeting_link_permissions_identity_fixed();
DELETE FROM public.schema_migrations WHERE name = '0044_dbrole3_stage_a_identity.sql';
