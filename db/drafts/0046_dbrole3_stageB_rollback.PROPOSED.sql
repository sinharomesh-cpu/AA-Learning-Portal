-- PROPOSED rollback of 0046 (DB-ROLE-3 Stage B; PO-39 implementation only, NOT approved for any shared database).
-- Run by the migration owner in ONE transaction (the runner, or psql --single-transaction -v ON_ERROR_STOP=1), and
-- only together with reverting the application to the pre-Stage-B code (which calls session_revoke_account again).
-- Changes no data: drops the 0046 functions, restores the previous bodies of account_set_password (0043) and child_set_paused (0042),
-- gives the runtime back EXECUTE on session_revoke_account, and deletes the schema_migrations row so 0046 can be
-- re-applied. If the Stage B grants (dbrole2_3b_grants.PROPOSED.sql) are in force, re-apply the Stage A grants first.
DROP FUNCTION aa_security.session_revoke_own_all(text, timestamptz);
DROP FUNCTION aa_security.child_sessions_revoke(uuid, uuid, text, timestamptz);
DROP FUNCTION aa_security.admin_revoke_child_sessions(text, uuid, timestamptz);
DROP FUNCTION aa_security.link_request_create(text, uuid, uuid, text[], text, text, int, text, text, timestamptz);
DROP FUNCTION aa_security.link_set_subjects(text, uuid, text[], timestamptz);
DROP FUNCTION aa_security.link_end_by_parent(text, uuid, timestamptz);
DROP FUNCTION aa_security.link_accept(text, uuid, timestamptz);
DROP FUNCTION aa_security.link_decline(text, uuid, text, text, timestamptz);
DROP FUNCTION aa_security.link_system_step(uuid, text, int, timestamptz);
DROP FUNCTION aa_security.meeting_permission_grant(text, uuid, uuid, timestamptz);
DROP FUNCTION aa_security.meeting_permission_withdraw(text, uuid, timestamptz);
DROP FUNCTION aa_security.resource_share(text, uuid, uuid, timestamptz);
DROP FUNCTION aa_security.resource_unshare(text, uuid, uuid, timestamptz);
DROP FUNCTION aa_security.sessions_revoke(uuid, text, text, uuid, timestamptz);
DROP FUNCTION aa_security.user_actor(text, text, timestamptz);

-- Previous bodies, verbatim: account_set_password from 0043 (R-3), child_set_paused from 0042.
CREATE OR REPLACE FUNCTION aa_security.account_set_password(p_account uuid, p_hash text, p_via text, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); n int; by_link boolean := p_via IS NOT NULL;
BEGIN
  IF NOT aa_security.argon2id(p_hash) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF by_link AND p_via NOT IN ('password_reset', 'set_password') THEN RAISE EXCEPTION 'invalid flow' USING ERRCODE = '22023'; END IF;
  UPDATE public.accounts SET password_hash = p_hash, credential_version = credential_version + 1,
         email_verified_at = CASE WHEN by_link THEN COALESCE(email_verified_at, t) ELSE email_verified_at END
   WHERE id = p_account AND role <> 'student';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN
    IF by_link THEN
      PERFORM aa_security.audit('PASSWORD_SET', 'success', p_account, p_account, jsonb_build_object('via', p_via), t);
      -- R-3 (PO-22): the first password set-up of an Admin or the Super Admin without a confirmed factor opens
      -- the 24-hour enrolment window. A password reset never opens one.
      IF p_via = 'set_password'
         AND EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account AND role IN ('admin', 'superadmin'))
         AND NOT EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = p_account AND confirmed_at IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM aa_security.enrolment_windows WHERE account_id = p_account) THEN
        PERFORM aa_security.window_open(p_account, 'password_set', NULL, t);
      END IF;
    ELSE
      PERFORM aa_security.audit('PASSWORD_CHANGE', 'success', p_account, p_account, NULL, t);
    END IF;
  END IF;
  RETURN n = 1;
END $$;

CREATE OR REPLACE FUNCTION aa_security.child_set_paused(p_parent uuid, p_child uuid, p_paused boolean, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now);
BEGIN
  IF NOT aa_security.guardian_ok(p_parent, p_child) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET status = CASE WHEN p_paused THEN 'suspended' ELSE 'active' END
   WHERE id = p_child AND status IN ('active', 'suspended');
  PERFORM aa_security.audit(CASE WHEN p_paused THEN 'CHILD_PAUSED' ELSE 'CHILD_RESUMED' END, 'success', p_parent, p_child, NULL, t);
END $$;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT EXECUTE ON FUNCTION aa_security.session_revoke_account(uuid, timestamptz) TO aa_runtime;
  END IF;
END $grants$;
DELETE FROM schema_migrations WHERE name = '0046_dbrole3_stage_b_actor_functions.sql';
