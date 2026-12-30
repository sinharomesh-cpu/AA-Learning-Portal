-- 0043 R-3 Admin MFA enrolment window (PO-22, approved 29 Dec 2026). PROVISIONAL NUMBER: it follows 0042, which is
-- itself provisional (RD-1D Stage 1 numbering). NOT for execution on TEST or production without separate approval.
--
-- Rules (PO-22):
--   * a 24-hour initial enrolment window, opened when an Admin or the Super Admin first sets a password through the
--     set-up link (account_set_password with p_via = 'set_password'); a password reset never opens one;
--   * enrolment needs a fresh password sign-in: a session created within the previous 15 minutes;
--   * a confirmed factor can never be overwritten by enrolment (0042 already refuses; kept);
--   * after expiry only the Super Admin, with a security code (aa_security.actor 'superadmin'), can reopen it;
--     reopening revokes the Admin's sessions and removes any unconfirmed secret;
--   * the window is single use: it closes when an authenticator is confirmed.
-- PO-32 (approved 30 Dec 2026): after mfa_reset_own (the factor's owner, with a code checked in the last 10 minutes)
-- an own_reset window opens for 15 minutes from that verified reset, for the session that made the reset only (or a
-- password sign-in within 15 minutes); single use; a confirmed factor is still never overwritten by enrolment.
-- PO-30 (approved 30 Dec 2026, Option A): superadmin_replace_lost_factor, when an Admin has lost both the
-- authenticator and every recovery code: Super Admin with MFA plus a fresh security code (step-up), recorded
-- out-of-band identity verification, a mandatory reason, audit MFA_FACTOR_REPLACED, all the Admin's sessions
-- revoked, unused recovery codes invalidated, the Admin notified by email, and at most one replacement per
-- account in 7 days. Then the normal 24-hour window and 15-minute freshness apply.
-- Audit: MFA_ENROL_WINDOW_OPENED {reason, expiresAt}, MFA_ENROL_REFUSED {reason}; MFA_ENROLLED closes the window.
-- PO-33 (approved 30 Dec 2026): existing Admins without a confirmed factor get NO window from this migration: the
-- Super Admin, signed in with MFA, reopens one deliberately for each eligible account.

CREATE TABLE aa_security.enrolment_windows (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id) ON DELETE CASCADE,
  reason     text NOT NULL CHECK (reason IN ('password_set', 'superadmin_reopen', 'own_reset', 'superadmin_replace')),
  opened_by  uuid REFERENCES public.accounts (id),
  opened_at  timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  -- PO-32: for an own_reset window, the session that made the verified reset (sha256 of its token).
  session_hash bytea,
  CHECK (expires_at > opened_at),
  CHECK ((reason = 'own_reset') = (session_hash IS NOT NULL))
);
REVOKE ALL ON aa_security.enrolment_windows FROM PUBLIC;

CREATE FUNCTION aa_security.window_open(p_account uuid, p_reason text, p_by uuid, p_at timestamptz,
  p_session bytea DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  -- PO-32: an own_reset window is valid for 15 minutes from the verified reset; every other window for 24 hours.
  e timestamptz := p_at + CASE WHEN p_reason = 'own_reset' THEN interval '15 minutes' ELSE interval '24 hours' END;
BEGIN
  INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_by, opened_at, expires_at, session_hash)
  VALUES (p_account, p_reason, p_by, p_at, e, CASE WHEN p_reason = 'own_reset' THEN p_session END)
  ON CONFLICT (account_id) DO UPDATE SET reason = EXCLUDED.reason, opened_by = EXCLUDED.opened_by,
    opened_at = EXCLUDED.opened_at, expires_at = EXCLUDED.expires_at, used_at = NULL, session_hash = EXCLUDED.session_hash;
  PERFORM aa_security.audit('MFA_ENROL_WINDOW_OPENED', 'success', p_by, p_account,
    jsonb_build_object('reason', p_reason, 'expiresAt', to_char(e AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')), p_at);
END $$;

/**
 * Whether this session may set up an authenticator now: 'open', or why not ('enrolled', 'no_window', 'used',
 * 'expired', 'not_fresh'). Fresh = the session was created by a password sign-in within the last 15 minutes, or
 * (own_reset, PO-32) it is the very session that made the verified reset, within the window's 15 minutes.
 */
CREATE FUNCTION aa_security.enrol_gate(p_account uuid, p_id_hash bytea, p_at timestamptz) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE w record; created timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = p_account AND confirmed_at IS NOT NULL) THEN RETURN 'enrolled'; END IF;
  SELECT * INTO w FROM aa_security.enrolment_windows WHERE account_id = p_account;
  IF NOT FOUND THEN RETURN 'no_window'; END IF;
  IF w.used_at IS NOT NULL THEN RETURN 'used'; END IF;
  IF w.expires_at <= p_at THEN RETURN 'expired'; END IF;
  SELECT s.created_at INTO created FROM public.sessions s WHERE s.id_hash = p_id_hash;
  IF created >= p_at - interval '15 minutes' THEN RETURN 'open'; END IF;
  IF w.reason = 'own_reset' AND w.opened_at >= p_at - interval '15 minutes' AND w.session_hash = p_id_hash THEN RETURN 'open'; END IF;
  RETURN 'not_fresh';
END $$;

/** For the security page: the gate for the signed-in Admin (no secret, no change). */
CREATE FUNCTION aa_security.mfa_enrol_state(p_token text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF s.role NOT IN ('admin', 'superadmin') THEN RETURN 'not_required'; END IF;
  RETURN aa_security.enrol_gate(s.account_id, s.id_hash, t);
END $$;

/** PO-22: the Super Admin (with a security code) reopens an Admin's expired or unused window. */
CREATE FUNCTION aa_security.superadmin_reopen_enrolment(p_token text, p_admin uuid, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'superadmin', t);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_admin AND role = 'admin' AND status = 'active') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  -- A confirmed factor is never replaced this way (PO-22): a lost phone uses a recovery code, and only when the
  -- recovery codes are lost too, superadmin_replace_lost_factor (PO-30).
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = p_admin AND confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'already enrolled' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = p_admin AND confirmed_at IS NULL;
  PERFORM aa_security.session_revoke_account(p_admin, t);
  PERFORM aa_security.window_open(p_admin, 'superadmin_reopen', a, t);
END $$;

/**
 * Step-up (PO-30): checks a fresh security code from the acting account's own confirmed authenticator, with the
 * same window and replay protection as mfa_check. A wrong code counts towards the sign-out limits and is audited.
 */
CREATE FUNCTION aa_security.stepup_code(p_account uuid, p_id_hash bytea, p_code text, p_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE f record; secret bytea; now_step bigint := floor(extract(epoch FROM p_at) / 30)::bigint; st bigint; ok_step bigint;
        c text := regexp_replace(COALESCE(p_code, ''), '\s', '', 'g'); r text;
BEGIN
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = p_account AND confirmed_at IS NOT NULL FOR UPDATE;
  IF FOUND AND c ~ '^\d{6}$' THEN
    secret := aa_security.unseal(f.secret_enc);
    FOR st IN now_step - 2 .. now_step + 2 LOOP
      IF (f.last_time_step IS NULL OR st > f.last_time_step) AND aa_security.totp(secret, st) = c::int THEN ok_step := st; EXIT; END IF;
    END LOOP;
  END IF;
  IF ok_step IS NULL THEN
    r := aa_security.mfa_fail(p_id_hash, p_account, p_at);
    PERFORM aa_security.audit('MFA_FAILED', 'failure', p_account, p_account, jsonb_build_object('stepUp', true, 'signedOut', r = 'signed_out'), p_at);
    RETURN false;
  END IF;
  UPDATE public.mfa_factors SET last_time_step = ok_step WHERE account_id = p_account;
  RETURN true;
END $$;

/**
 * PO-30 (Option A): replace the security-code factor of an Admin who has lost both the authenticator and every
 * recovery code. Returns 'ok', or the refusal reason (audited as MFA_FACTOR_REPLACE_REFUSED, and a wrong step-up
 * code also counts towards the sign-out limits, so refusals are returned, not raised). A caller who is not the
 * Super Admin with MFA gets 42501 from aa_security.actor before anything is read. It replaces only when all hold:
 *   - the actor is the Super Admin with an MFA-verified session (aa_security.actor) AND a fresh code now (step-up);
 *   - the target is another, active Admin (never a Super Admin, never the actor) with a confirmed factor;
 *   - independent out-of-band identity verification is recorded: method and a reference (e.g. a ticket number);
 *   - a reason of 20 to 500 characters;
 *   - no replacement for this account in the previous 7 days (no silent or repeated replacement).
 * Effects, in one transaction: factor removed; unused recovery codes invalidated; every session of the Admin
 * revoked; email notice queued to the Admin; audit MFA_FACTOR_REPLACED; a 24-hour superadmin_replace window, in
 * which the Admin must still sign in with their password within 15 minutes before setting up the new app.
 */
CREATE FUNCTION aa_security.superadmin_replace_lost_factor(p_token text, p_admin uuid, p_code text, p_method text,
  p_reference text, p_reason text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'superadmin', t); s record;
        target record; why text; n_codes int; n_sessions int;
        ref text := btrim(COALESCE(p_reference, '')); rsn text := btrim(COALESCE(p_reason, ''));
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  SELECT id, role, status, email, display_name INTO target FROM public.accounts WHERE id = p_admin;
  why := CASE
    WHEN target.id IS NULL OR target.role <> 'admin' OR target.status <> 'active' OR target.id = a THEN 'not_eligible'
    WHEN NOT EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = p_admin AND confirmed_at IS NOT NULL) THEN 'no_confirmed_factor'
    WHEN p_method IS NULL OR p_method NOT IN ('video_call', 'in_person', 'callback_known_number') THEN 'verification_missing'
    WHEN char_length(ref) NOT BETWEEN 4 AND 120 THEN 'verification_missing'
    WHEN char_length(rsn) NOT BETWEEN 20 AND 500 THEN 'reason_missing'
    WHEN EXISTS (SELECT 1 FROM public.audit_events WHERE event_type = 'MFA_FACTOR_REPLACED' AND subject_id = p_admin
                 AND occurred_at > t - interval '7 days') THEN 'replaced_recently'
  END;
  IF why IS NULL AND NOT aa_security.stepup_code(a, s.id_hash, p_code, t) THEN why := 'code_wrong'; END IF;
  IF why IS NOT NULL THEN
    PERFORM aa_security.audit('MFA_FACTOR_REPLACE_REFUSED', 'denied', a, p_admin, jsonb_build_object('reason', why), t);
    RETURN why;
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = p_admin;
  UPDATE public.recovery_codes SET used_at = t WHERE account_id = p_admin AND used_at IS NULL;
  GET DIAGNOSTICS n_codes = ROW_COUNT;
  n_sessions := aa_security.session_revoke_account(p_admin, t);
  INSERT INTO public.email_outbox (to_address, template, payload, dedupe_key)
  VALUES (target.email, 'admin_security_code_replaced', jsonb_build_object('name', target.display_name),
          'mfa-replaced:' || p_admin::text || ':' || floor(extract(epoch FROM t))::bigint::text);
  PERFORM aa_security.audit('MFA_FACTOR_REPLACED', 'success', a, p_admin, jsonb_build_object(
    'method', p_method, 'reference', ref, 'reason', rsn, 'recoveryCodesInvalidated', n_codes,
    'sessionsRevoked', n_sessions, 'notified', true), t);
  PERFORM aa_security.window_open(p_admin, 'superadmin_replace', a, t);
  RETURN 'ok';
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_enrol_start(p_token text, p_now timestamptz) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; secret bytea := aa_crypto.gen_random_bytes(20); g text;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND OR s.role NOT IN ('admin', 'superadmin') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NOT NULL) THEN RETURN NULL; END IF;
  g := aa_security.enrol_gate(s.account_id, s.id_hash, t);
  IF g <> 'open' THEN
    PERFORM aa_security.audit('MFA_ENROL_REFUSED', 'denied', s.account_id, s.account_id, jsonb_build_object('reason', g), t);
    RETURN NULL;
  END IF;
  INSERT INTO public.mfa_factors (account_id, secret_enc, created_at) VALUES (s.account_id, aa_security.seal(secret), t)
  ON CONFLICT (account_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, created_at = EXCLUDED.created_at, last_time_step = NULL
   WHERE public.mfa_factors.confirmed_at IS NULL;
  RETURN secret;
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_pending_secret(p_token text, p_now timestamptz) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s record; f record; t timestamptz := aa_security.at(p_now);
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- R-3: a pending secret is never shown again once the window has closed or the sign-in is no longer fresh.
  IF aa_security.enrol_gate(s.account_id, s.id_hash, t) <> 'open' THEN RETURN NULL; END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN aa_security.unseal(f.secret_enc);
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_check(p_token text, p_code text, p_enrolment boolean, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; f record; secret bytea; now_step bigint; st bigint;
        c text := regexp_replace(COALESCE(p_code, ''), '\s', '', 'g'); ok_step bigint; r text; acct uuid;
        fail_type constant text := CASE WHEN p_enrolment THEN 'MFA_ENROL_FAILED' ELSE 'MFA_FAILED' END; g text;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND THEN
    acct := aa_security.token_account(p_token);
    IF acct IS NOT NULL THEN
      PERFORM aa_security.audit(fail_type, 'failure', acct, acct, jsonb_build_object('signedOut', true), t);
    END IF;
    RETURN 'signed_out';
  END IF;
  IF (SELECT count(*) FROM aa_security.mfa_failures WHERE account_id = s.account_id AND at > t - interval '15 minutes') >= 10 THEN
    UPDATE public.sessions SET revoked_at = t WHERE id_hash = s.id_hash;
    PERFORM aa_security.audit(fail_type, 'failure', s.account_id, s.account_id, jsonb_build_object('signedOut', true), t);
    RETURN 'signed_out';
  END IF;
  IF p_enrolment THEN
    -- R-3 (PO-22): confirming a new authenticator needs an open window and a fresh password sign-in.
    g := aa_security.enrol_gate(s.account_id, s.id_hash, t);
    IF g <> 'open' THEN
      PERFORM aa_security.audit('MFA_ENROL_REFUSED', 'denied', s.account_id, s.account_id, jsonb_build_object('reason', g), t);
      RETURN 'window_closed';
    END IF;
  END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id FOR UPDATE;
  IF FOUND AND (f.confirmed_at IS NULL) = p_enrolment AND c ~ '^\d{6}$' THEN
    secret := aa_security.unseal(f.secret_enc);
    now_step := floor(extract(epoch FROM t) / 30)::bigint;
    FOR st IN now_step - 2 .. now_step + 2 LOOP
      IF (f.last_time_step IS NULL OR st > f.last_time_step) AND aa_security.totp(secret, st) = c::int THEN ok_step := st; EXIT; END IF;
    END LOOP;
  END IF;
  IF ok_step IS NULL THEN
    r := aa_security.mfa_fail(s.id_hash, s.account_id, t);
    PERFORM aa_security.audit(fail_type, 'failure', s.account_id, s.account_id, jsonb_build_object('signedOut', r = 'signed_out'), t);
    RETURN r;
  END IF;
  UPDATE public.mfa_factors SET last_time_step = ok_step, confirmed_at = COALESCE(confirmed_at, t) WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = t, mfa_failures = 0 WHERE id_hash = s.id_hash;
  IF p_enrolment THEN
    UPDATE aa_security.enrolment_windows SET used_at = t WHERE account_id = s.account_id AND used_at IS NULL;
  END IF;
  PERFORM aa_security.audit(CASE WHEN p_enrolment THEN 'MFA_ENROLLED' ELSE 'MFA_SUCCEEDED' END, 'success',
                            s.account_id, s.account_id, NULL, t);
  RETURN 'ok';
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_reset_own(p_token text, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND OR s.mfa_verified_at IS NULL OR s.mfa_verified_at < t - interval '10 minutes' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = NULL WHERE account_id = s.account_id AND revoked_at IS NULL;
  PERFORM aa_security.audit('MFA_RESET', 'success', s.account_id, s.account_id, NULL, t);
  -- R-3: the verified owner of the factor may set up a new one: a window opens, needing the same freshness.
  PERFORM aa_security.window_open(s.account_id, 'own_reset', s.account_id, t, s.id_hash);
END $$;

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

-- New functions are executable by PUBLIC by default: take that away first (0042 does the same), then grant the
-- three the application calls. Schema USAGE on aa_security is already limited by 0042.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aa_security FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA aa_security FROM PUBLIC;

DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT EXECUTE ON FUNCTION aa_security.mfa_enrol_state(text, timestamptz),
      aa_security.superadmin_reopen_enrolment(text, uuid, timestamptz),
      aa_security.superadmin_replace_lost_factor(text, uuid, text, text, text, text, timestamptz) TO aa_runtime;
  END IF;
END $g$;
