-- PROPOSED (PO-39 DB-ROLE-3 Stage B, implementation only; NOT APPLIED to any shared database, not approved for TEST):
-- the Stage A grants (dbrole2_3a_grants.PROPOSED.sql) with the runtime's direct relationship writes removed. Every
-- INSERT and state change on teacher_student_links, meeting_link_permissions and resource_shares goes through the
-- actor-bound functions of migration 0046. One UPDATE column stays on each table solely for row locks
-- (SELECT ... FOR UPDATE); dbrole3b_lock_only.PROPOSED.sql refuses any real UPDATE by aa_runtime, as DB-ROLE-2c
-- does for guardian_links. Usable only once the application calls the 0046 functions (Stage B slice 2).
-- PROPOSED DB-ROLE-2 grants for aa_runtime (NOT APPROVED, NOT A MIGRATION). DB-ROLE-1 with the sensitive
-- identity-security tables narrowed (BA review 28 Dec 2026 §6). Requires dbrole2_security_functions.PROPOSED.sql.
-- Applied only to throwaway local / CI databases by the runtime-role harness.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM aa_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM aa_runtime;
GRANT USAGE ON SCHEMA public TO aa_runtime;
GRANT SELECT ON public.accounts TO aa_runtime;
GRANT UPDATE (display_name, time_zone) ON public.accounts TO aa_runtime;  -- everything else via aa_security functions
GRANT SELECT ON public.admin_permissions TO aa_runtime;  -- writes: aa_security.superadmin_* only
GRANT SELECT, INSERT, UPDATE ON public.ai_sessions TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.answers TO aa_runtime;
GRANT SELECT, INSERT ON public.assignment_events TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.assignment_targets TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.assignments TO aa_runtime;
GRANT SELECT, INSERT ON public.audit_events TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.book_chapter_files TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.book_chapters TO aa_runtime;
GRANT SELECT, INSERT, DELETE ON public.book_children TO aa_runtime;
GRANT UPDATE (book_id) ON public.book_children TO aa_runtime;  -- G-1: row locks only (concept_diagram_author_lock: FOR SHARE OF book_children); never updated
GRANT SELECT, INSERT, UPDATE ON public.book_revisions TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.books TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.chapter_concept_diagrams TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.concept_diagram_publications TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.concept_diagram_series TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.concept_diagram_takedowns TO aa_runtime;
GRANT SELECT, INSERT, DELETE ON public.concept_links TO aa_runtime;
GRANT SELECT, INSERT, DELETE ON public.concept_nodes TO aa_runtime;
GRANT SELECT, INSERT ON public.consents TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.email_outbox TO aa_runtime;
GRANT SELECT ON public.guardian_links TO aa_runtime;
GRANT UPDATE (status) ON public.guardian_links TO aa_runtime;  -- row locks only; trigger guardian_links_lock_only refuses any UPDATE by aa_runtime; INSERT via aa_security.parent_create_child
GRANT SELECT, INSERT, DELETE, UPDATE ON public.learning_packages TO aa_runtime;
GRANT SELECT, INSERT ON public.lesson_chapters TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.lesson_meeting_links TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.lessons TO aa_runtime;
GRANT SELECT, INSERT ON public.lessons_kept TO aa_runtime;
GRANT UPDATE (lesson_id) ON public.lessons_kept TO aa_runtime;  -- row locks only; the application never updates this table
GRANT SELECT, INSERT, DELETE ON public.listing_prices TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.material_requests TO aa_runtime;
GRANT SELECT, UPDATE (withdrawn_how) ON public.meeting_link_permissions TO aa_runtime;  -- Stage B (B-3): row locks only; grant/withdraw via aa_security.meeting_permission_*
GRANT SELECT (account_id, confirmed_at, created_at) ON public.mfa_factors TO aa_runtime;  -- never secret_enc
GRANT SELECT, UPDATE ON public.notification_throttles TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.notifications TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.one_time_tokens TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.pending_connects TO aa_runtime;
GRANT SELECT ON public.platform_settings TO aa_runtime;  -- writes: aa_security.superadmin_set_settings only
GRANT SELECT, INSERT, UPDATE ON public.pricing_migration_log TO aa_runtime;
GRANT USAGE ON SEQUENCE public.pricing_migration_log_id_seq TO aa_runtime;
GRANT SELECT, INSERT ON public.questions TO aa_runtime;
GRANT SELECT, INSERT, DELETE ON public.rate_events TO aa_runtime;
GRANT USAGE ON SEQUENCE public.rate_events_id_seq TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.rate_negotiations TO aa_runtime;
GRANT SELECT, INSERT ON public.rate_offers TO aa_runtime;
GRANT SELECT (id, account_id, created_at, used_at) ON public.recovery_codes TO aa_runtime;  -- never code_hash
GRANT SELECT, UPDATE (unshared_at) ON public.resource_shares TO aa_runtime;  -- Stage B: row locks only; share/unshare via aa_security.resource_*
GRANT SELECT (account_id, created_at) ON public.sessions TO aa_runtime;  -- never id_hash; sessions via aa_security.session_*
GRANT SELECT, INSERT, DELETE, UPDATE ON public.sign_in_throttle TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.stored_files TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.student_profiles TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.teacher_enquiries TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.teacher_listings TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.teacher_photos TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.teacher_profiles TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.teacher_resources TO aa_runtime;
GRANT SELECT, UPDATE (status) ON public.teacher_student_links TO aa_runtime;  -- Stage B (B-1): row locks only; every write via aa_security.link_*
GRANT SELECT, INSERT, DELETE, UPDATE ON public.teacher_usual_times TO aa_runtime;
GRANT SELECT, INSERT ON public.teacher_verification_decisions TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.teacher_verification_requests TO aa_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE ON public.upload_parts TO aa_runtime;
GRANT SELECT, INSERT, DELETE ON public.worksheet_questions TO aa_runtime;
GRANT SELECT, INSERT, UPDATE ON public.worksheets TO aa_runtime;
