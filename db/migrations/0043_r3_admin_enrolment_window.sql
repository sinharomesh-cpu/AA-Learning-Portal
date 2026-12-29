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
-- Proposed for PO confirmation (PO-32): after mfa_reset_own (the factor's owner, with a code checked in the last
-- 10 minutes) a window opens for that account; the 15-minute freshness is met by that reset itself.
-- Audit: MFA_ENROL_WINDOW_OPENED {reason, expiresAt}, MFA_ENROL_REFUSED {reason}; MFA_ENROLLED closes the window.
-- Existing Admins without a confirmed factor get NO window from this migration: the Super Admin reopens one (PO-33).

CREATE TABLE aa_security.enrolment_windows (
  account_id uuid PRIMARY KEY REFERENCES public.accounts (id) ON DELETE CASCADE,
  reason     text NOT NULL CHECK (reason IN ('password_set', 'superadmin_reopen', 'own_reset')),
  opened_by  uuid REFERENCES public.accounts (id),
  opened_at  timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  CHECK (expires_at > opened_at)
);
REVOKE ALL ON aa_security.enrolment_windows FROM PUBLIC;

CREATE FUNCTION aa_security.window_open(p_account uuid, p_reason text, p_by uuid, p_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_by, opened_at, expires_at)
  VALUES (p_account, p_reason, p_by, p_at, p_at + interval '24 hours')
  ON CONFLICT (account_id) DO UPDATE SET reason = EXCLUDED.reason, opened_by = EXCLUDED.opened_by,
    opened_at = EXCLUDED.opened_at, expires_at = EXCLUDED.expires_at, used_at = NULL;
  PERFORM aa_security.audit('MFA_ENROL_WINDOW_OPENED', 'success', p_by, p_account,
    jsonb_build_object('reason', p_reason, 'expiresAt', to_char((p_at + interval '24 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')), p_at);
END $$;

/**
 * Whether this session may set up an authenticator now: 'open', or why not ('enrolled', 'no_window', 'used',
 * 'expired', 'not_fresh'). Fresh = the session was created by a password sign-in within the last 15 minutes, or
 * (own_reset) the window was opened by the verified owner within the last 15 minutes.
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
  IF w.reason = 'own_reset' AND w.opened_at >= p_at - interval '15 minutes' AND created <= w.opened_at THEN RETURN 'open'; END IF;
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
  -- A confirmed factor is never replaced this way (PO-22); a lost phone uses a recovery code (see PO-30).
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = p_admin AND confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'already enrolled' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = p_admin AND confirmed_at IS NULL;
  PERFORM aa_security.session_revoke_account(p_admin, t);
  PERFORM aa_security.window_open(p_admin, 'superadmin_reopen', a, t);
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
  PERFORM aa_security.window_open(s.account_id, 'own_reset', s.account_id, t);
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
-- two the application calls. Schema USAGE on aa_security is already limited by 0042.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aa_security FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA aa_security FROM PUBLIC;

DO $g$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT EXECUTE ON FUNCTION aa_security.mfa_enrol_state(text, timestamptz),
      aa_security.superadmin_reopen_enrolment(text, uuid, timestamptz) TO aa_runtime;
  END IF;
END $g$;
