-- 0046 (number reserved by PO-40, 31 Dec 2026). DB-ROLE-3 Stage B (PO-39 implementation approval; NOT approved for
-- execution on any shared database: migration, TEST grants and deployment are separate gates).
--
-- Closes, once the application calls these functions and the Stage B grants (db/drafts/dbrole2_3b_grants.PROPOSED.sql)
-- remove the runtime's direct writes:
--   B-1  the runtime could create a teacher-link request naming any guardian and then set it active itself;
--   B-3  the runtime could grant a meeting-link permission naming any guardian;
--   R-8  aa_security.session_revoke_account could sign any account out with no audit row.
--
-- Actor rule: every function a person triggers takes the RAW session token and resolves the acting account in the
-- database (aa_security.user_actor), exactly as the DB-ROLE-2 tier P functions do. No function takes the acting
-- parent or teacher as a parameter, so the runtime can no longer name another identity: created_by_parent_id,
-- granted_by, withdrawn_by and the accepting teacher are always the session's own account. The existing data
-- triggers (lifecycle, roles, subjects, identity_fixed, meeting_link_permissions_before_*, resource_shares_linked)
-- still apply underneath and are unchanged.
-- System steps (expiry, sending an approved teacher's waiting requests, narrowing subjects after a subject change)
-- take no actor: each is allowed only when the data itself requires it, so calling one early or for the wrong
-- row changes nothing.
-- Audit (R-9 Option A, PO decision 1 Jan 2027): every function below writes its business audit row itself, with
-- aa_security.audit, in the same transaction as the change: a successful change cannot commit without its row, and a
-- failed audit insert rolls the change back. One row per relationship row changed (per link, permission or share),
-- with the existing event types (LINK_*, TEACHER_LINK_*, MEETING_LINKS_*, RESOURCE_*). The actor is always the
-- session's account (system steps: none); nothing is written when nothing changed. R-8 revocations also write their
-- row here. The application no longer writes these rows (it still writes refusals, outcome 'denied').
-- Every function: SECURITY DEFINER, fixed search_path with pg_temp last, EXECUTE revoked from PUBLIC.

-- ------------------------------------------------------------------ internal helpers (no grants)
/** The active account of a live session with the given role; 42501 otherwise. A stored hash never works. */
CREATE FUNCTION aa_security.user_actor(p_token text, p_role text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, p_now);
  IF NOT FOUND OR s.status <> 'active' OR s.role IS DISTINCT FROM p_role THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN s.account_id;
END $$;

/** R-8: every revocation reachable by the runtime is audited with a cause, in the same transaction. */
CREATE FUNCTION aa_security.sessions_revoke(p_account uuid, p_type text, p_cause text, p_actor uuid, p_at timestamptz)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int;
BEGIN
  IF p_type NOT IN ('SESSIONS_REVOKED', 'CHILD_SESSIONS_REVOKED')
     OR p_cause NOT IN ('sign_out_everywhere', 'parent_request', 'reset', 'parent_deactivated') THEN
    RAISE EXCEPTION 'invalid cause' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sessions SET revoked_at = p_at WHERE account_id = p_account AND revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM aa_security.audit(p_type, 'success', p_actor, p_account, jsonb_build_object('reason', p_cause, 'count', n), p_at);
  RETURN n;
END $$;

-- ================================================================== R-8: audited revocation (granted)
/** "Sign out everywhere" for the session's own account (account page). SESSIONS_REVOKED {reason, count}. */
CREATE FUNCTION aa_security.session_revoke_own_all(p_token text, p_now timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid;
BEGIN
  SELECT account_id INTO a FROM aa_security.live_session(p_token, t);
  IF a IS NULL THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  RETURN aa_security.sessions_revoke(a, 'SESSIONS_REVOKED', 'sign_out_everywhere', a, t);
END $$;

/**
 * A guardian signs a child out (tier O, as the other child functions of 0042: the parent's step-up is checked by the
 * application, the guardian link here). CHILD_SESSIONS_REVOKED {reason, count}, the row the application wrote before.
 */
CREATE FUNCTION aa_security.child_sessions_revoke(p_parent uuid, p_child uuid, p_reason text, p_now timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now);
BEGIN
  IF NOT aa_security.guardian_ok(p_parent, p_child) OR p_reason NOT IN ('parent_request', 'reset') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN aa_security.sessions_revoke(p_child, 'CHILD_SESSIONS_REVOKED', p_reason, p_parent, t);
END $$;

/**
 * OC-72 (1): after an Admin deactivates a parent, that parent's children are signed out unless another of their
 * parents is active. Tier P ('accounts'); the parent must already be deactivated. Returns the children signed out.
 */
CREATE FUNCTION aa_security.admin_revoke_child_sessions(p_token text, p_parent uuid, p_now timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'accounts', t); c record; n int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_parent AND role = 'parent' AND status = 'deactivated') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  FOR c IN
    SELECT g.student_id AS id FROM public.guardian_links g
    WHERE g.parent_id = p_parent AND g.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM public.guardian_links o JOIN public.accounts p ON p.id = o.parent_id
                      WHERE o.student_id = g.student_id AND o.parent_id <> p_parent AND o.status = 'active' AND p.status = 'active')
  LOOP
    PERFORM aa_security.sessions_revoke(c.id, 'CHILD_SESSIONS_REVOKED', 'parent_deactivated', a, t);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

/**
 * 0043's account_set_password (R-3 enrolment window kept verbatim), now also ending the account's sessions itself
 * (the application called session_revoke_account straight after it). The credential_version bump already ends them;
 * this makes it explicit. The PASSWORD_SET / PASSWORD_CHANGE row covers the revocation (same event).
 */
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
    -- Stage B (R-8): the sessions end here, in the audited function (the application no longer calls a revocation).
    UPDATE public.sessions SET revoked_at = t WHERE account_id = p_account AND revoked_at IS NULL;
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

/** 0042's child_set_paused, now also ending the child's sessions on pause (CHILD_PAUSED covers it). */
CREATE OR REPLACE FUNCTION aa_security.child_set_paused(p_parent uuid, p_child uuid, p_paused boolean, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now);
BEGIN
  IF NOT aa_security.guardian_ok(p_parent, p_child) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET status = CASE WHEN p_paused THEN 'suspended' ELSE 'active' END
   WHERE id = p_child AND status IN ('active', 'suspended');
  IF p_paused THEN
    UPDATE public.sessions SET revoked_at = t WHERE account_id = p_child AND revoked_at IS NULL;
  END IF;
  PERFORM aa_security.audit(CASE WHEN p_paused THEN 'CHILD_PAUSED' ELSE 'CHILD_RESUMED' END, 'success', p_parent, p_child, NULL, t);
END $$;

-- ================================================================== teacher links (B-1)
/**
 * A parent asks a teacher to teach one child. The parent is the session's account and must be an active guardian of
 * the child. 'pending' waits for AA Pro approval of a new teacher; 'requested' goes to the teacher now, for p_days
 * days (1-30). LINK_REQUEST_SENT {request, status, newAccount, from | again} for this one request. p_context says
 * which parent action made it (business context only; it cannot name an actor): 'email', 'new_account',
 * 'directory', 'again' or 'change'.
 */
CREATE FUNCTION aa_security.link_request_create(p_token text, p_teacher uuid, p_child uuid, p_subjects text[], p_source text,
                                                p_status text, p_days int, p_message text, p_context text, p_now timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'parent', t); new_id uuid;
        d jsonb;
BEGIN
  IF NOT aa_security.guardian_ok(a, p_child) OR p_source NOT IN ('parent_added', 'booking')
     OR p_status NOT IN ('pending', 'requested') OR p_days NOT BETWEEN 1 AND 30
     OR p_context IS NULL OR p_context NOT IN ('email', 'new_account', 'directory', 'again', 'change') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.teacher_student_links (teacher_id, student_id, created_by_parent_id, source, status, subjects,
                                           requested_at, expires_at, parent_message, created_at)
  VALUES (p_teacher, p_child, a, p_source, p_status, p_subjects,
          CASE WHEN p_status = 'requested' THEN t END,
          CASE WHEN p_status = 'requested' THEN t + make_interval(days => p_days) END, p_message, t)
  RETURNING id INTO new_id;
  d := jsonb_build_object('request', new_id, 'status', p_status, 'newAccount', p_context = 'new_account');
  IF p_context IN ('directory', 'change') THEN d := d || jsonb_build_object('from', p_context); END IF;
  IF p_context = 'again' THEN d := d || jsonb_build_object('again', true); END IF;
  PERFORM aa_security.audit('LINK_REQUEST_SENT', 'success', a, p_teacher, d, t);
  RETURN new_id;
END $$;

/**
 * A guardian of the link's child changes the subjects of a waiting request or an active link.
 * TEACHER_LINK_CHANGED {link, subjects, removed} when the subjects really change; a call that changes nothing writes
 * nothing and returns false.
 */
CREATE FUNCTION aa_security.link_set_subjects(p_token text, p_link uuid, p_subjects text[], p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'parent', t); l record;
        next text[];
BEGIN
  SELECT * INTO l FROM public.teacher_student_links WHERE id = p_link FOR UPDATE;
  IF NOT FOUND OR l.status = 'removed' OR NOT aa_security.guardian_ok(a, l.student_id) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  next := ARRAY(SELECT DISTINCT s FROM unnest(p_subjects) s ORDER BY 1);
  IF next = ARRAY(SELECT DISTINCT s FROM unnest(l.subjects) s ORDER BY 1) THEN RETURN false; END IF;
  UPDATE public.teacher_student_links SET subjects = next WHERE id = p_link;
  PERFORM aa_security.audit('TEACHER_LINK_CHANGED', 'success', a, l.teacher_id, jsonb_build_object(
    'link', p_link, 'subjects', array_to_string(next, ','),
    'removed', array_to_string(ARRAY(SELECT s FROM unnest(l.subjects) s WHERE NOT s = ANY (next) ORDER BY 1), ',')), t);
  RETURN true;
END $$;

/**
 * A guardian ends a link: an active link is removed (TEACHER_LINK_REMOVED {link}); a waiting request (pending or
 * requested) is withdrawn (LINK_REQUEST_WITHDRAWN {request}). Returns 'removed' or 'withdrawn'.
 */
CREATE FUNCTION aa_security.link_end_by_parent(p_token text, p_link uuid, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'parent', t); l record;
BEGIN
  SELECT * INTO l FROM public.teacher_student_links WHERE id = p_link FOR UPDATE;
  IF NOT FOUND OR l.status = 'removed' OR NOT aa_security.guardian_ok(a, l.student_id) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF l.status = 'active' THEN
    UPDATE public.teacher_student_links SET status = 'removed', removed_at = t WHERE id = p_link;
    PERFORM aa_security.audit('TEACHER_LINK_REMOVED', 'success', a, l.teacher_id, jsonb_build_object('link', p_link), t);
    RETURN 'removed';
  END IF;
  UPDATE public.teacher_student_links SET status = 'removed', removed_at = t, ended_as = 'withdrawn' WHERE id = p_link;
  PERFORM aa_security.audit('LINK_REQUEST_WITHDRAWN', 'success', a, l.teacher_id, jsonb_build_object('request', p_link), t);
  RETURN 'withdrawn';
END $$;

/**
 * The named teacher accepts a request waiting for them, before it expires. Access starts for those subjects only.
 * LINK_REQUEST_ACCEPTED {request, subjects}, subject the child.
 */
CREATE FUNCTION aa_security.link_accept(p_token text, p_link uuid, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'teacher', t); l record;
BEGIN
  SELECT * INTO l FROM public.teacher_student_links WHERE id = p_link FOR UPDATE;
  IF NOT FOUND OR l.teacher_id <> a OR l.status <> 'requested' OR t >= l.expires_at THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.teacher_student_links SET status = 'active', answered_at = t WHERE id = p_link;
  PERFORM aa_security.audit('LINK_REQUEST_ACCEPTED', 'success', a, l.student_id,
    jsonb_build_object('request', p_link, 'subjects', array_to_string(l.subjects, ',')), t);
  RETURN l.student_id;
END $$;

/**
 * The named teacher declines a request waiting for them, with a reason (the note is optional).
 * LINK_REQUEST_DECLINED {request, reason}, subject the child; the free-text note is never audited (FR-038.12).
 */
CREATE FUNCTION aa_security.link_decline(p_token text, p_link uuid, p_reason text, p_note text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'teacher', t); l record;
BEGIN
  SELECT * INTO l FROM public.teacher_student_links WHERE id = p_link FOR UPDATE;
  IF NOT FOUND OR l.teacher_id <> a OR l.status <> 'requested' OR t >= l.expires_at THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.teacher_student_links
     SET status = 'removed', removed_at = t, answered_at = t, ended_as = 'declined', decline_reason = p_reason, decline_note = p_note
   WHERE id = p_link;
  PERFORM aa_security.audit('LINK_REQUEST_DECLINED', 'success', a, l.student_id,
    jsonb_build_object('request', p_link, 'reason', p_reason), t);
  RETURN l.student_id;
END $$;

/**
 * System steps on one link, allowed only when the data requires them (no actor; a call that the data does not
 * require changes nothing, writes nothing and returns false):
 *   expire   a request waiting for the teacher whose expiry time has passed; it ends at its expiry time
 *            (LINK_REQUEST_EXPIRED {request})
 *   send     a request waiting for AA Pro approval, once the teacher is active and approved (p_days 1-30)
 *            (LINK_REQUEST_SENT {request, status 'requested', onApproval})
 *   narrow   an open link keeps only the subjects the teacher is approved for (TEACHER_LINK_SUBJECTS_REDUCED
 *            {link, removed}); ends it when none remain (TEACHER_LINK_ENDED_SUBJECTS {link})
 */
CREATE FUNCTION aa_security.link_system_step(p_link uuid, p_step text, p_days int, p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); l record; teaches text[]; keep text[];
BEGIN
  IF p_step IS NULL OR p_step NOT IN ('expire', 'send', 'narrow') THEN
    RAISE EXCEPTION 'invalid step' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO l FROM public.teacher_student_links WHERE id = p_link FOR UPDATE;
  IF NOT FOUND OR l.status = 'removed' THEN RETURN false; END IF;
  IF p_step = 'expire' THEN
    IF l.status <> 'requested' OR l.expires_at > t THEN RETURN false; END IF;
    UPDATE public.teacher_student_links SET status = 'removed', removed_at = l.expires_at, ended_as = 'expired' WHERE id = p_link;
    PERFORM aa_security.audit('LINK_REQUEST_EXPIRED', 'success', NULL, l.teacher_id, jsonb_build_object('request', p_link), t);
    RETURN true;
  ELSIF p_step = 'send' THEN
    IF l.status <> 'pending' OR p_days NOT BETWEEN 1 AND 30 OR NOT EXISTS (
         SELECT 1 FROM public.accounts ac JOIN public.teacher_profiles tp ON tp.account_id = ac.id
         WHERE ac.id = l.teacher_id AND ac.role = 'teacher' AND ac.status = 'active' AND tp.approval_status = 'approved') THEN
      RETURN false;
    END IF;
    UPDATE public.teacher_student_links SET status = 'requested', requested_at = t, expires_at = t + make_interval(days => p_days)
     WHERE id = p_link;
    PERFORM aa_security.audit('LINK_REQUEST_SENT', 'success', NULL, l.teacher_id,
      jsonb_build_object('request', p_link, 'status', 'requested', 'onApproval', true), t);
    RETURN true;
  END IF;
  -- narrow
  SELECT tp.subjects INTO teaches FROM public.teacher_profiles tp WHERE tp.account_id = l.teacher_id AND tp.approval_status = 'approved';
  keep := ARRAY(SELECT s FROM unnest(l.subjects) s WHERE s = ANY (COALESCE(teaches, '{}')));
  IF cardinality(keep) = cardinality(l.subjects) THEN RETURN false; END IF;
  IF cardinality(keep) = 0 THEN
    UPDATE public.teacher_student_links SET status = 'removed', removed_at = t WHERE id = p_link;
    PERFORM aa_security.audit('TEACHER_LINK_ENDED_SUBJECTS', 'success', NULL, l.teacher_id, jsonb_build_object('link', p_link), t);
  ELSE
    UPDATE public.teacher_student_links SET subjects = keep WHERE id = p_link;
    PERFORM aa_security.audit('TEACHER_LINK_SUBJECTS_REDUCED', 'success', NULL, l.teacher_id, jsonb_build_object(
      'link', p_link, 'removed', array_to_string(ARRAY(SELECT s FROM unnest(l.subjects) s WHERE NOT s = ANY (keep)), ',')), t);
  END IF;
  RETURN true;
END $$;

-- ================================================================== meeting-link permissions (B-3)
/**
 * A guardian allows a linked teacher to set meeting links for the child. granted_by is the session's parent.
 * MEETING_LINKS_ALLOWED {permission}, subject the child.
 */
CREATE FUNCTION aa_security.meeting_permission_grant(p_token text, p_teacher uuid, p_child uuid, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'parent', t); new_id uuid;
BEGIN
  IF NOT aa_security.guardian_ok(a, p_child) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.meeting_link_permissions (teacher_id, student_id, granted_by) VALUES (p_teacher, p_child, a)
  RETURNING id INTO new_id;
  PERFORM aa_security.audit('MEETING_LINKS_ALLOWED', 'success', a, p_child, jsonb_build_object('permission', new_id), t);
  RETURN new_id;
END $$;

/**
 * A guardian of the child withdraws a live permission. withdrawn_by is the session's parent.
 * MEETING_LINKS_STOPPED {permission}, subject the child; nothing is written for a permission already withdrawn.
 */
CREATE FUNCTION aa_security.meeting_permission_withdraw(p_token text, p_permission uuid, p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'parent', t); m record;
BEGIN
  SELECT * INTO m FROM public.meeting_link_permissions WHERE id = p_permission FOR UPDATE;
  IF NOT FOUND OR NOT aa_security.guardian_ok(a, m.student_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF m.withdrawn_at IS NOT NULL THEN RETURN false; END IF;
  UPDATE public.meeting_link_permissions SET withdrawn_how = 'parent', withdrawn_by = a WHERE id = p_permission;
  PERFORM aa_security.audit('MEETING_LINKS_STOPPED', 'success', a, m.student_id, jsonb_build_object('permission', p_permission), t);
  RETURN true;
END $$;

-- ================================================================== resource shares
/**
 * The owning teacher shares an active resource with a child linked for its subject (resource_shares_linked).
 * RESOURCE_SHARED {resourceId, share, subject}, subject the child, for a new share; an existing live share is left
 * as it is and writes nothing (returns NULL).
 */
CREATE FUNCTION aa_security.resource_share(p_token text, p_resource uuid, p_child uuid, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'teacher', t); new_id uuid;
        subj text;
BEGIN
  SELECT subject INTO subj FROM public.teacher_resources WHERE id = p_resource AND teacher_id = a AND archived_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.resource_shares (resource_id, student_id, shared_at) VALUES (p_resource, p_child, t)
  ON CONFLICT (resource_id, student_id) WHERE unshared_at IS NULL DO NOTHING
  RETURNING id INTO new_id;
  IF new_id IS NOT NULL THEN
    PERFORM aa_security.audit('RESOURCE_SHARED', 'success', a, p_child,
      jsonb_build_object('resourceId', p_resource, 'share', new_id, 'subject', subj), t);
  END IF;
  RETURN new_id;
END $$;

/**
 * The owning teacher stops sharing a resource with a child. Returns whether a live share ended.
 * RESOURCE_UNSHARED {resourceId}, subject the child, only when a live share ended.
 */
CREATE FUNCTION aa_security.resource_unshare(p_token text, p_resource uuid, p_child uuid, p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.user_actor(p_token, 'teacher', t); n int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.teacher_resources WHERE id = p_resource AND teacher_id = a) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.resource_shares SET unshared_at = t WHERE resource_id = p_resource AND student_id = p_child AND unshared_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN
    PERFORM aa_security.audit('RESOURCE_UNSHARED', 'success', a, p_child, jsonb_build_object('resourceId', p_resource), t);
  END IF;
  RETURN n = 1;
END $$;

-- ================================================================== privileges
REVOKE ALL ON FUNCTION
  aa_security.user_actor(text, text, timestamptz), aa_security.sessions_revoke(uuid, text, text, uuid, timestamptz),
  aa_security.session_revoke_own_all(text, timestamptz), aa_security.child_sessions_revoke(uuid, uuid, text, timestamptz),
  aa_security.admin_revoke_child_sessions(text, uuid, timestamptz),
  aa_security.link_request_create(text, uuid, uuid, text[], text, text, int, text, text, timestamptz),
  aa_security.link_set_subjects(text, uuid, text[], timestamptz), aa_security.link_end_by_parent(text, uuid, timestamptz),
  aa_security.link_accept(text, uuid, timestamptz), aa_security.link_decline(text, uuid, text, text, timestamptz),
  aa_security.link_system_step(uuid, text, int, timestamptz),
  aa_security.meeting_permission_grant(text, uuid, uuid, timestamptz), aa_security.meeting_permission_withdraw(text, uuid, timestamptz),
  aa_security.resource_share(text, uuid, uuid, timestamptz), aa_security.resource_unshare(text, uuid, uuid, timestamptz)
FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    -- R-8: the unaudited account-wide revocation is no longer callable by the runtime (internal callers only).
    REVOKE EXECUTE ON FUNCTION aa_security.session_revoke_account(uuid, timestamptz) FROM aa_runtime;
    GRANT EXECUTE ON FUNCTION
      aa_security.session_revoke_own_all(text, timestamptz), aa_security.child_sessions_revoke(uuid, uuid, text, timestamptz),
      aa_security.admin_revoke_child_sessions(text, uuid, timestamptz),
      aa_security.link_request_create(text, uuid, uuid, text[], text, text, int, text, text, timestamptz),
      aa_security.link_set_subjects(text, uuid, text[], timestamptz), aa_security.link_end_by_parent(text, uuid, timestamptz),
      aa_security.link_accept(text, uuid, timestamptz), aa_security.link_decline(text, uuid, text, text, timestamptz),
      aa_security.link_system_step(uuid, text, int, timestamptz),
      aa_security.meeting_permission_grant(text, uuid, uuid, timestamptz), aa_security.meeting_permission_withdraw(text, uuid, timestamptz),
      aa_security.resource_share(text, uuid, uuid, timestamptz), aa_security.resource_unshare(text, uuid, uuid, timestamptz)
    TO aa_runtime;
  END IF;
END $grants$;
