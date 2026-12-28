-- =====================================================================================================
-- PROPOSED DB-ROLE-2: protected functions for the sensitive identity-security tables.
-- NOT APPROVED. NOT A MIGRATION (no number). NOT TO BE EXECUTED on TEST, shared or production databases.
-- Applied only to throwaway local / CI databases by the runtime-role harness (tests/runtime).
--
-- Threat model (BA review 28 Dec 2026, §6). A compromised runtime credential (the aa_runtime
-- connection string, without the application's own secrets) must not be able to:
--   promote any account to Super Admin or Admin; grant Admin permissions; manufacture an MFA
--   verification; read, replace or remove MFA factors or recovery codes; or change platform
--   settings. Each is enforced here in the database, not in application code.
--
-- Design:
--   * Schema aa_security, owned by the table owner; every function SECURITY DEFINER with
--     search_path = pg_catalog, public, pg_temp and fully qualified names. PUBLIC has no EXECUTE.
--     public stays on the path only because existing triggers on these tables call helpers such as
--     require_role() unqualified; pg_catalog comes first, and aa_runtime has no CREATE on public, so
--     nothing can be planted there (test P13).
--   * Functions take the RAW session token and hash it here (sha256, as hashToken() does). The
--     hash alone, which a reader of the sessions table could see, is never enough to act.
--     aa_runtime gets no privilege on public.sessions at all.
--   * TOTP (RFC 6238: SHA-1, 6 digits, 30 s, +-60 s, as otplib is configured today) and recovery
--     codes are verified HERE. The TOTP secret is encrypted with a key in an owner-only table,
--     so neither the runtime credential nor AUTH_SECRET can read it. Wrong codes are limited per
--     account (10 in 15 minutes) as well as per session (5), so starting fresh sessions does not
--     allow guessing.
--   * aa_runtime keeps SELECT where the application reads (accounts, admin_permissions,
--     platform_settings; mfa_factors and recovery_codes without the secret / hash columns) and
--     UPDATE only on accounts (display_name, time_zone).
-- Residual risks (documented, not solved here): see the DB-ROLE response, R-1 .. R-5.
-- Requires: pgcrypto (available on Neon and on PostgreSQL 16/17/18 contrib).
-- =====================================================================================================

CREATE SCHEMA IF NOT EXISTS aa_crypto;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA aa_crypto;
REVOKE ALL ON SCHEMA aa_crypto FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS aa_security;
REVOKE ALL ON SCHEMA aa_security FROM PUBLIC;

-- ------------------------------------------------------------------ owner-only data (no grants)
CREATE TABLE IF NOT EXISTS aa_security.keys (
  purpose text PRIMARY KEY CHECK (purpose IN ('mfa_secret', 'recovery_code')),
  key     bytea NOT NULL CHECK (octet_length(key) = 32)
);
INSERT INTO aa_security.keys (purpose, key)
VALUES ('mfa_secret', aa_crypto.gen_random_bytes(32)), ('recovery_code', aa_crypto.gen_random_bytes(32))
ON CONFLICT (purpose) DO NOTHING;

CREATE TABLE IF NOT EXISTS aa_security.session_policy (
  role             text PRIMARY KEY,
  idle_minutes     integer NOT NULL CHECK (idle_minutes BETWEEN 1 AND 1440),
  absolute_minutes integer NOT NULL CHECK (absolute_minutes BETWEEN 1 AND 1440)
);
-- Same values as SESSION_POLICY in src/server/auth/sessions.ts (OC-35).
INSERT INTO aa_security.session_policy VALUES
  ('student', 60, 720), ('parent', 120, 720), ('teacher', 120, 720), ('admin', 30, 480), ('superadmin', 30, 480)
ON CONFLICT (role) DO NOTHING;

CREATE TABLE IF NOT EXISTS aa_security.setting_ranges (
  key text PRIMARY KEY, min integer NOT NULL, max integer NOT NULL, CHECK (min <= max)
);
-- Same ranges as SETTING_RANGES (src/server/files/limits.ts), RATE_LIMIT_RANGES
-- (src/lib/rateNegotiation.ts) and the pricing switch (value 1, or no row).
INSERT INTO aa_security.setting_ranges VALUES
  ('file_uploads_per_day', 1, 1000), ('file_mb_per_account', 1, 1000), ('database_allowance_mb', 100, 100000),
  ('storage_warn_percent', 10, 95), ('storage_stop_percent', 20, 98),
  ('rate_active_per_parent', 1, 50), ('rate_new_per_day', 1, 100), ('pricing_model_v2', 1, 1)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS aa_security.mfa_failures (
  account_id uuid NOT NULL REFERENCES public.accounts (id) ON DELETE CASCADE,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mfa_failures_account ON aa_security.mfa_failures (account_id, at DESC);

REVOKE ALL ON ALL TABLES IN SCHEMA aa_security FROM PUBLIC;

-- ------------------------------------------------------------------ internal helpers (no grants)
CREATE OR REPLACE FUNCTION aa_security.token_hash(p_token text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) $$;

CREATE OR REPLACE FUNCTION aa_security.audit(p_type text, p_outcome text, p_actor uuid, p_subject uuid, p_details jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.audit_events (occurred_at, event_type, outcome, actor_id, subject_id, details)
  VALUES (pg_catalog.now(), p_type, p_outcome, p_actor, p_subject,
          COALESCE(p_details, '{}'::jsonb) || '{"source":"db"}'::jsonb)
$$;

/**
 * The live session for a raw token, with the same rules as loadSession(): not revoked, inside both
 * expiries, current credential version, and an account allowed to sign in. Locks the session row.
 */
CREATE OR REPLACE FUNCTION aa_security.live_session(p_token text)
RETURNS TABLE (id_hash bytea, account_id uuid, role text, status text, mfa_verified_at timestamptz,
               reauthenticated_at timestamptz, mfa_failures integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_token IS NULL OR length(p_token) < 32 OR length(p_token) > 200 THEN RETURN; END IF;
  RETURN QUERY
    SELECT s.id_hash, s.account_id, a.role, a.status, s.mfa_verified_at, s.reauthenticated_at, s.mfa_failures
    FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
    WHERE s.id_hash = aa_security.token_hash(p_token)
      AND s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
      AND s.credential_version = a.credential_version
      AND (a.status = 'active' OR (a.status = 'pending_approval' AND a.role = 'teacher'))
    FOR UPDATE OF s;
END $$;

/** The acting account for a privileged call. Raises 42501 (one message) on any failure. */
CREATE OR REPLACE FUNCTION aa_security.actor(p_token text, p_roles text[], p_permission text DEFAULT NULL,
                                             p_need_mfa boolean DEFAULT true)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; perms text[];
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND OR s.status <> 'active' OR NOT (s.role = ANY (p_roles)) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_need_mfa AND s.mfa_verified_at IS NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF s.role = 'admin' AND p_permission IS NOT NULL THEN
    SELECT permissions INTO perms FROM public.admin_permissions WHERE account_id = s.account_id FOR SHARE;
    IF perms IS NULL OR NOT (p_permission = ANY (perms)) THEN
      RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN s.account_id;
END $$;

/** RFC 6238 / RFC 4226 code for one time step. */
CREATE OR REPLACE FUNCTION aa_security.totp(p_secret bytea, p_step bigint) RETURNS integer
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE h bytea; o integer;
BEGIN
  h := aa_crypto.hmac(int8send(p_step), p_secret, 'sha1');
  o := get_byte(h, 19) & 15;
  RETURN (((get_byte(h, o) & 127)::bigint << 24) | (get_byte(h, o + 1) << 16) | (get_byte(h, o + 2) << 8)
          | get_byte(h, o + 3)) % 1000000;
END $$;

CREATE OR REPLACE FUNCTION aa_security.key_for(p_purpose text) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT key FROM aa_security.keys WHERE purpose = p_purpose $$;

CREATE OR REPLACE FUNCTION aa_security.seal(p_secret bytea) RETURNS bytea
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT aa_crypto.pgp_sym_encrypt_bytea(p_secret, encode(aa_security.key_for('mfa_secret'), 'hex'), 'cipher-algo=aes256') $$;

CREATE OR REPLACE FUNCTION aa_security.unseal(p_sealed bytea) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT aa_crypto.pgp_sym_decrypt_bytea(p_sealed, encode(aa_security.key_for('mfa_secret'), 'hex')) $$;

CREATE OR REPLACE FUNCTION aa_security.recovery_hash(p_code text) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT aa_crypto.hmac(convert_to(regexp_replace(upper(p_code), '[^A-Z0-9]', '', 'g'), 'UTF8'),
                            aa_security.key_for('recovery_code'), 'sha256') $$;

/** A wrong code: counted on the session (5 sign it out) and on the account (10 in 15 min lock it). */
CREATE OR REPLACE FUNCTION aa_security.mfa_fail(p_id_hash bytea, p_account uuid, p_type text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  INSERT INTO aa_security.mfa_failures (account_id) VALUES (p_account);
  UPDATE public.sessions SET mfa_failures = mfa_failures + 1,
         revoked_at = CASE WHEN mfa_failures + 1 >= 5 THEN now() ELSE revoked_at END
   WHERE id_hash = p_id_hash RETURNING mfa_failures INTO n;
  PERFORM aa_security.audit(p_type, 'failure', p_account, p_account, jsonb_build_object('failures', n));
  RETURN CASE WHEN n >= 5 THEN 'signed_out' ELSE 'wrong_code' END;
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_locked(p_account uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT count(*) >= 10 FROM aa_security.mfa_failures WHERE account_id = p_account AND at > now() - interval '15 minutes' $$;

/** Checks a code against the factor (confirmed or not); returns the accepted step or NULL. Replays are refused. */
CREATE OR REPLACE FUNCTION aa_security.check_code(p_account uuid, p_code text, p_confirmed boolean) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE f record; secret bytea; now_step bigint; st bigint; c text := regexp_replace(COALESCE(p_code, ''), '\s', '', 'g');
BEGIN
  IF c !~ '^\d{6}$' THEN RETURN NULL; END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = p_account FOR UPDATE;
  IF NOT FOUND OR (f.confirmed_at IS NOT NULL) <> p_confirmed THEN RETURN NULL; END IF;
  secret := aa_security.unseal(f.secret_enc);
  now_step := floor(extract(epoch FROM clock_timestamp()) / 30)::bigint;
  FOR st IN now_step - 2 .. now_step + 2 LOOP
    IF (f.last_time_step IS NULL OR st > f.last_time_step) AND aa_security.totp(secret, st) = c::integer THEN
      RETURN st;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- ================================================================== granted: sessions
/** Starts a session for an account whose password the application has checked (R-1). mfa_verified_at is always NULL. */
CREATE OR REPLACE FUNCTION aa_security.session_create(p_token text, p_account uuid)
RETURNS TABLE (idle_expires_at timestamptz, absolute_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a record; pol record;
BEGIN
  IF p_token IS NULL OR length(p_token) < 32 OR length(p_token) > 200 THEN
    RAISE EXCEPTION 'invalid token' USING ERRCODE = '22023';
  END IF;
  SELECT id, role, status, credential_version INTO a FROM public.accounts WHERE id = p_account FOR SHARE;
  IF NOT FOUND OR NOT (a.status = 'active' OR (a.status = 'pending_approval' AND a.role = 'teacher')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO pol FROM aa_security.session_policy WHERE role = a.role;
  INSERT INTO public.sessions (id_hash, account_id, credential_version, created_at, last_seen_at,
                               idle_expires_at, absolute_expires_at, reauthenticated_at, mfa_verified_at)
  VALUES (aa_security.token_hash(p_token), a.id, a.credential_version, now(), now(),
          now() + make_interval(mins => pol.idle_minutes), now() + make_interval(mins => pol.absolute_minutes), now(), NULL);
  RETURN QUERY SELECT now() + make_interval(mins => pol.idle_minutes), now() + make_interval(mins => pol.absolute_minutes);
END $$;

/** The session for a raw token (loadSession reads this instead of the table). */
CREATE OR REPLACE FUNCTION aa_security.session_lookup(p_token text)
RETURNS TABLE (account_id uuid, created_at timestamptz, last_seen_at timestamptz, idle_expires_at timestamptz,
               absolute_expires_at timestamptz, reauthenticated_at timestamptz, mfa_verified_at timestamptz,
               reauth_failures integer, mfa_failures integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.account_id, s.created_at, s.last_seen_at, s.idle_expires_at, s.absolute_expires_at, s.reauthenticated_at,
         s.mfa_verified_at, s.reauth_failures, s.mfa_failures
  FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
  WHERE length(p_token) BETWEEN 32 AND 200 AND s.id_hash = aa_security.token_hash(p_token)
    AND s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
    AND s.credential_version = a.credential_version
$$;

/** Moves the idle expiry forward, never past the absolute expiry. */
CREATE OR REPLACE FUNCTION aa_security.session_touch(p_token text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.sessions s
     SET last_seen_at = now(),
         idle_expires_at = LEAST(s.absolute_expires_at, now() + make_interval(mins => p.idle_minutes))
    FROM public.accounts a, aa_security.session_policy p
   WHERE s.id_hash = aa_security.token_hash(p_token) AND s.revoked_at IS NULL AND a.id = s.account_id AND p.role = a.role
$$;

CREATE OR REPLACE FUNCTION aa_security.session_revoke(p_token text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ UPDATE public.sessions SET revoked_at = now() WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL $$;

/** Ending sessions only ever reduces access (R-4: a compromised runtime can sign people out). */
CREATE OR REPLACE FUNCTION aa_security.session_revoke_account(p_account uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$ DECLARE n integer;
BEGIN UPDATE public.sessions SET revoked_at = now() WHERE account_id = p_account AND revoked_at IS NULL;
      GET DIAGNOSTICS n = ROW_COUNT; RETURN n; END $$;

/** The result of a password re-check made by the application (Argon2; R-2). */
CREATE OR REPLACE FUNCTION aa_security.session_reauth_result(p_token text, p_ok boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  IF p_ok THEN
    UPDATE public.sessions SET reauthenticated_at = now(), reauth_failures = 0
     WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL;
    RETURN false;
  END IF;
  UPDATE public.sessions SET reauth_failures = reauth_failures + 1,
         revoked_at = CASE WHEN reauth_failures + 1 >= 5 THEN now() ELSE revoked_at END
   WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL RETURNING reauth_failures INTO n;
  RETURN n IS NULL OR n >= 5;
END $$;

-- ================================================================== granted: MFA
/** Starts (or restarts) enrolment for an Admin or Super Admin without a confirmed factor. Returns the secret once (R-3). */
CREATE OR REPLACE FUNCTION aa_security.mfa_enrol_start(p_token text) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; secret bytea := aa_crypto.gen_random_bytes(20);
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND OR s.role NOT IN ('admin', 'superadmin') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NOT NULL) THEN RETURN NULL; END IF;
  INSERT INTO public.mfa_factors (account_id, secret_enc, created_at) VALUES (s.account_id, aa_security.seal(secret), now())
  ON CONFLICT (account_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, created_at = EXCLUDED.created_at, last_time_step = NULL
   WHERE public.mfa_factors.confirmed_at IS NULL;
  RETURN secret;
END $$;

/** The unconfirmed secret again (the enrolment page is reloaded); never a confirmed one. */
CREATE OR REPLACE FUNCTION aa_security.mfa_pending_secret(p_token text) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; f record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NULL;
  IF NOT FOUND OR f.created_at < now() - interval '1 hour' THEN RETURN NULL; END IF;
  RETURN aa_security.unseal(f.secret_enc);
END $$;

/** 'ok' | 'wrong_code' | 'signed_out' | 'locked'. Confirms the factor and marks this session verified. */
CREATE OR REPLACE FUNCTION aa_security.mfa_enrol_confirm(p_token text, p_code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; st bigint;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF aa_security.mfa_locked(s.account_id) THEN RETURN 'locked'; END IF;
  st := aa_security.check_code(s.account_id, p_code, false);
  IF st IS NULL THEN RETURN aa_security.mfa_fail(s.id_hash, s.account_id, 'MFA_ENROL_FAILED'); END IF;
  UPDATE public.mfa_factors SET confirmed_at = now(), last_time_step = st WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = now(), mfa_failures = 0 WHERE id_hash = s.id_hash;
  PERFORM aa_security.audit('MFA_ENROLLED', 'success', s.account_id, s.account_id, '{}');
  RETURN 'ok';
END $$;

/** 'ok' | 'wrong_code' | 'signed_out' | 'locked'. The only way a session becomes MFA-verified with a code. */
CREATE OR REPLACE FUNCTION aa_security.mfa_verify(p_token text, p_code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; st bigint;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF aa_security.mfa_locked(s.account_id) THEN RETURN 'locked'; END IF;
  st := aa_security.check_code(s.account_id, p_code, true);
  IF st IS NULL THEN RETURN aa_security.mfa_fail(s.id_hash, s.account_id, 'MFA_FAILED'); END IF;
  UPDATE public.mfa_factors SET last_time_step = st WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = now(), mfa_failures = 0 WHERE id_hash = s.id_hash;
  PERFORM aa_security.audit('MFA_VERIFIED', 'success', s.account_id, s.account_id, '{}');
  RETURN 'ok';
END $$;

/** 'ok' | 'wrong_code' | 'signed_out' | 'locked'. A recovery code works once. */
CREATE OR REPLACE FUNCTION aa_security.mfa_redeem_recovery(p_token text, p_code text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; used uuid;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF aa_security.mfa_locked(s.account_id) THEN RETURN 'locked'; END IF;
  UPDATE public.recovery_codes SET used_at = now()
   WHERE account_id = s.account_id AND used_at IS NULL AND code_hash = aa_security.recovery_hash(COALESCE(p_code, ''))
  RETURNING id INTO used;
  IF used IS NULL THEN RETURN aa_security.mfa_fail(s.id_hash, s.account_id, 'RECOVERY_CODE_FAILED'); END IF;
  UPDATE public.sessions SET mfa_verified_at = now(), mfa_failures = 0 WHERE id_hash = s.id_hash;
  PERFORM aa_security.audit('RECOVERY_CODE_USED', 'success', s.account_id, s.account_id, '{}');
  RETURN 'ok';
END $$;

/** Ten new recovery codes, shown once; needs a code check in the last 10 minutes (MFA_RECENT_MINUTES). */
CREATE OR REPLACE FUNCTION aa_security.recovery_codes_issue(p_token text) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record; codes text[] := '{}'; c text; alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- pragma: allowlist secret (code alphabet, not a secret)
        b bytea; i integer; j integer;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND OR s.role NOT IN ('admin', 'superadmin') OR s.mfa_verified_at IS NULL
     OR s.mfa_verified_at < now() - interval '10 minutes' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.recovery_codes WHERE account_id = s.account_id;
  FOR i IN 1 .. 10 LOOP
    b := aa_crypto.gen_random_bytes(8); c := '';
    FOR j IN 0 .. 7 LOOP c := c || substr(alphabet, (get_byte(b, j) % 32) + 1, 1); END LOOP;
    c := substr(c, 1, 4) || '-' || substr(c, 5, 4);
    INSERT INTO public.recovery_codes (account_id, code_hash, created_at) VALUES (s.account_id, aa_security.recovery_hash(c), now());
    codes := codes || c;
  END LOOP;
  PERFORM aa_security.audit('RECOVERY_CODES_CREATED', 'success', s.account_id, s.account_id, '{}');
  RETURN codes;
END $$;

/** Removes the caller's own authenticator; needs a recent code check. Every session must verify again. */
CREATE OR REPLACE FUNCTION aa_security.mfa_reset_own(p_token text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND OR s.mfa_verified_at IS NULL OR s.mfa_verified_at < now() - interval '10 minutes' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = NULL WHERE account_id = s.account_id AND revoked_at IS NULL;
  PERFORM aa_security.audit('MFA_RESET', 'success', s.account_id, s.account_id, '{}');
END $$;

-- ================================================================== granted: accounts
CREATE OR REPLACE FUNCTION aa_security.clean_email(p_email text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT lower(btrim(p_email)) $$;

/** Self-registration (accounts.ts:155): parent or teacher only, waiting for the email link. */
CREATE OR REPLACE FUNCTION aa_security.account_register(p_role text, p_email text, p_name text, p_password_hash text, p_time_zone text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE id uuid;
BEGIN
  IF p_role NOT IN ('parent', 'teacher') OR p_password_hash IS NULL OR p_password_hash !~ '^\$argon2id\$' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.accounts (role, status, email, display_name, password_hash, time_zone)
  VALUES (p_role, 'pending_email', aa_security.clean_email(p_email), p_name, p_password_hash, p_time_zone) RETURNING accounts.id INTO id;
  RETURN id;
END $$;

/** Consumes an email_verify token (accounts.ts:202). Returns the account and role, or nothing. */
CREATE OR REPLACE FUNCTION aa_security.account_confirm_email(p_token text)
RETURNS TABLE (account_id uuid, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE acc uuid;
BEGIN
  UPDATE public.one_time_tokens SET used_at = now()
   WHERE token_hash = aa_security.token_hash(p_token) AND purpose = 'email_verify' AND used_at IS NULL AND expires_at > now()
  RETURNING one_time_tokens.account_id INTO acc;
  IF acc IS NULL THEN RETURN; END IF;
  RETURN QUERY
    UPDATE public.accounts a SET email_verified_at = now(),
           status = CASE WHEN a.role = 'teacher' THEN 'pending_approval' ELSE 'active' END
     WHERE a.id = acc AND a.status = 'pending_email' AND a.role IN ('parent', 'teacher')
    RETURNING a.id, a.role;
END $$;

/** Consumes a password_reset / set_password token (accounts.ts:387); signs every session out. */
CREATE OR REPLACE FUNCTION aa_security.account_set_password_by_token(p_token text, p_purpose text, p_password_hash text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE acc uuid;
BEGIN
  IF p_purpose NOT IN ('password_reset', 'set_password') OR p_password_hash !~ '^\$argon2id\$' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.one_time_tokens SET used_at = now()
   WHERE token_hash = aa_security.token_hash(p_token) AND purpose = p_purpose AND used_at IS NULL AND expires_at > now()
  RETURNING account_id INTO acc;
  IF acc IS NULL THEN RETURN NULL; END IF;
  UPDATE public.accounts SET password_hash = p_password_hash, credential_version = credential_version + 1,
         email_verified_at = COALESCE(email_verified_at, now())
   WHERE id = acc AND role IN ('parent', 'teacher', 'admin', 'superadmin');
  PERFORM aa_security.session_revoke_account(acc);
  PERFORM aa_security.audit('PASSWORD_SET', 'success', acc, acc, jsonb_build_object('purpose', p_purpose));
  RETURN acc;
END $$;

/** Changing one's own password (accounts.ts:440) after a password re-check in the last 5 minutes (R-2). */
CREATE OR REPLACE FUNCTION aa_security.account_change_own_password(p_token text, p_password_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token);
  IF NOT FOUND OR s.role = 'student' OR s.reauthenticated_at < now() - interval '5 minutes'
     OR p_password_hash !~ '^\$argon2id\$' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.accounts SET password_hash = p_password_hash, credential_version = credential_version + 1 WHERE id = s.account_id;
  PERFORM aa_security.session_revoke_account(s.account_id);
  PERFORM aa_security.audit('PASSWORD_CHANGED', 'success', s.account_id, s.account_id, '{}');
END $$;

/** The guardian check for parent actions on a child: an active link from an active parent. */
CREATE OR REPLACE FUNCTION aa_security.parent_of(p_token text, p_child uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.actor(p_token, ARRAY['parent'], NULL, false);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.guardian_links g JOIN public.accounts c ON c.id = g.student_id
                 WHERE g.parent_id = p AND g.student_id = p_child AND g.status = 'active' AND c.role = 'student'
                 FOR SHARE OF g) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN p;
END $$;

/** A parent adds a child (children.ts:268, :274): the account and the guardian link together. */
CREATE OR REPLACE FUNCTION aa_security.parent_create_child(p_token text, p_username text, p_name text,
                                                           p_password_hash text, p_time_zone text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.actor(p_token, ARRAY['parent'], NULL, false); id uuid;
BEGIN
  IF p_password_hash !~ '^\$argon2id\$' THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.accounts (role, status, username, display_name, password_hash, time_zone)
  VALUES ('student', 'active', p_username, p_name, p_password_hash, p_time_zone) RETURNING accounts.id INTO id;
  INSERT INTO public.guardian_links (parent_id, student_id) VALUES (p, id);
  PERFORM aa_security.audit('CHILD_ACCOUNT_CREATED', 'success', p, id, '{}');
  RETURN id;
END $$;

CREATE OR REPLACE FUNCTION aa_security.parent_set_child_password(p_token text, p_child uuid, p_password_hash text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.parent_of(p_token, p_child);
BEGIN
  IF p_password_hash !~ '^\$argon2id\$' THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET password_hash = p_password_hash, credential_version = credential_version + 1 WHERE id = p_child;
  PERFORM aa_security.audit('CHILD_PASSWORD_RESET', 'success', p, p_child, '{}');
  RETURN aa_security.session_revoke_account(p_child);
END $$;

CREATE OR REPLACE FUNCTION aa_security.parent_set_child_paused(p_token text, p_child uuid, p_paused boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.parent_of(p_token, p_child);
BEGIN
  UPDATE public.accounts SET status = CASE WHEN p_paused THEN 'suspended' ELSE 'active' END
   WHERE id = p_child AND status IN ('active', 'suspended');
  IF p_paused THEN PERFORM aa_security.session_revoke_account(p_child); END IF;
  PERFORM aa_security.audit(CASE WHEN p_paused THEN 'CHILD_PAUSED' ELSE 'CHILD_RESUMED' END, 'success', p, p_child, '{}');
END $$;

/** A parent names a new teacher (teacherLinks.ts:407): waiting for approval, no password. */
CREATE OR REPLACE FUNCTION aa_security.parent_invite_teacher(p_token text, p_email text, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.actor(p_token, ARRAY['parent'], NULL, false); id uuid;
BEGIN
  INSERT INTO public.accounts (role, status, email, display_name)
  VALUES ('teacher', 'pending_approval', aa_security.clean_email(p_email), p_name) RETURNING accounts.id INTO id;
  RETURN id;
END $$;

/**
 * A parent withdraws, or re-opens, a teacher they invited who never set a password (teacherLinks.ts
 * :394, :850): pending_approval <-> deactivated with the given reason. Nothing else.
 */
CREATE OR REPLACE FUNCTION aa_security.parent_teacher_invite_status(p_token text, p_teacher uuid, p_withdraw boolean, p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE p uuid := aa_security.actor(p_token, ARRAY['parent'], NULL, false); n integer;
BEGIN
  UPDATE public.accounts a
     SET status = CASE WHEN p_withdraw THEN 'deactivated' ELSE 'pending_approval' END,
         status_reason = CASE WHEN p_withdraw THEN p_reason ELSE NULL END
   WHERE a.id = p_teacher AND a.role = 'teacher' AND a.password_hash IS NULL
     AND a.status = CASE WHEN p_withdraw THEN 'pending_approval' ELSE 'deactivated' END
     AND (NOT p_withdraw OR EXISTS (SELECT 1 FROM public.teacher_profiles tp
                                    WHERE tp.account_id = a.id AND tp.added_by_parent_id = p));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

/** An Admin with 'accounts' (or the Super Admin) adds a parent or teacher (admin.ts:343). */
CREATE OR REPLACE FUNCTION aa_security.admin_create_adult(p_token text, p_role text, p_email text, p_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['admin', 'superadmin'], 'accounts'); id uuid;
BEGIN
  IF p_role NOT IN ('parent', 'teacher') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name)
  VALUES (p_role, CASE WHEN p_role = 'teacher' THEN 'pending_approval' ELSE 'active' END, aa_security.clean_email(p_email), p_name)
  RETURNING accounts.id INTO id;
  PERFORM aa_security.audit('ACCOUNT_CREATED_BY_ADMIN', 'success', a, id, jsonb_build_object('role', p_role));
  RETURN id;
END $$;

/** Name and email of a parent or teacher (admin.ts:386). Never an Admin or the Super Admin. */
CREATE OR REPLACE FUNCTION aa_security.admin_update_contact(p_token text, p_account uuid, p_name text, p_email text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['admin', 'superadmin'], 'accounts'); n integer;
BEGIN
  UPDATE public.accounts SET display_name = p_name, email = aa_security.clean_email(p_email)
   WHERE id = p_account AND role IN ('parent', 'teacher');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN PERFORM aa_security.audit('ACCOUNT_UPDATED', 'success', a, p_account, '{}'); END IF;
  RETURN n = 1;
END $$;

/**
 * Status of a parent, teacher or child (admin.ts:434, :441). Admins never change an Admin or the
 * Super Admin here; 'accounts' permission needed. Deactivating or suspending signs them out.
 */
CREATE OR REPLACE FUNCTION aa_security.admin_set_status(p_token text, p_account uuid, p_status text, p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['admin', 'superadmin'], 'accounts'); n integer;
BEGIN
  IF p_status NOT IN ('active', 'suspended', 'deactivated', 'pending_approval') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.accounts SET status = p_status, status_reason = CASE WHEN p_status = 'active' OR p_status = 'pending_approval' THEN NULL ELSE p_reason END
   WHERE id = p_account AND role IN ('parent', 'teacher', 'student')
     AND (p_status <> 'pending_approval' OR role = 'teacher')
     AND status <> 'pending_email';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 AND p_status IN ('suspended', 'deactivated') THEN PERFORM aa_security.session_revoke_account(p_account); END IF;
  IF n = 1 THEN PERFORM aa_security.audit('ACCOUNT_STATUS_SET', 'success', a, p_account, jsonb_build_object('status', p_status)); END IF;
  RETURN n = 1;
END $$;

/** Teacher approval (admin.ts:600): 'teacher_approvals' permission; pending_approval -> active only. */
CREATE OR REPLACE FUNCTION aa_security.admin_approve_teacher(p_token text, p_teacher uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['admin', 'superadmin'], 'teacher_approvals'); n integer;
BEGIN
  UPDATE public.accounts SET status = 'active' WHERE id = p_teacher AND role = 'teacher' AND status = 'pending_approval';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN PERFORM aa_security.audit('TEACHER_ACTIVATED', 'success', a, p_teacher, '{}'); END IF;
  RETURN n = 1;
END $$;

-- ================================================================== granted: Super Admin only
/** A new Admin with permissions (admin.ts:130, :133). The role is always 'admin'. */
CREATE OR REPLACE FUNCTION aa_security.superadmin_create_admin(p_token text, p_email text, p_name text, p_permissions text[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['superadmin']); id uuid;
BEGIN
  IF COALESCE(cardinality(p_permissions), 0) = 0 THEN RAISE EXCEPTION 'no permissions' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name)
  VALUES ('admin', 'active', aa_security.clean_email(p_email), p_name) RETURNING accounts.id INTO id;
  INSERT INTO public.admin_permissions (account_id, permissions, granted_by, updated_at)
  VALUES (id, ARRAY(SELECT DISTINCT unnest(p_permissions) ORDER BY 1), a, now());
  PERFORM aa_security.audit('ADMIN_CREATED', 'success', a, id, jsonb_build_object('permissions', to_jsonb(p_permissions)));
  RETURN id;
END $$;

/** Permissions and active state of an Admin (admin.ts:166, :170). */
CREATE OR REPLACE FUNCTION aa_security.superadmin_set_admin(p_token text, p_admin uuid, p_permissions text[], p_active boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['superadmin']); n integer;
BEGIN
  IF p_active AND COALESCE(cardinality(p_permissions), 0) = 0 THEN RAISE EXCEPTION 'no permissions' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM public.accounts WHERE id = p_admin AND role = 'admin' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.admin_permissions SET permissions = ARRAY(SELECT DISTINCT unnest(COALESCE(p_permissions, '{}')) ORDER BY 1),
         granted_by = a, updated_at = now() WHERE account_id = p_admin;
  UPDATE public.accounts SET status = CASE WHEN p_active THEN 'active' ELSE 'deactivated' END WHERE id = p_admin AND role = 'admin';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF NOT p_active THEN PERFORM aa_security.session_revoke_account(p_admin); END IF;
  PERFORM aa_security.audit('ADMIN_UPDATED', 'success', a, p_admin, jsonb_build_object('active', p_active));
  RETURN n = 1;
END $$;

/**
 * Platform settings (files/limits.ts:87, pricingModel.ts:54/:58, rateNegotiations.ts:93): only the
 * allowlisted keys, inside their ranges; a JSON null removes the row. One audit event per call.
 */
CREATE OR REPLACE FUNCTION aa_security.superadmin_set_settings(p_token text, p_settings jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE a uuid := aa_security.actor(p_token, ARRAY['superadmin']); k text; v jsonb; r record; n integer := 0;
BEGIN
  IF jsonb_typeof(p_settings) <> 'object' THEN RAISE EXCEPTION 'invalid' USING ERRCODE = '22023'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p_settings) LOOP
    SELECT * INTO r FROM aa_security.setting_ranges WHERE key = k;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown setting' USING ERRCODE = '22023'; END IF;
    IF jsonb_typeof(v) = 'null' THEN
      DELETE FROM public.platform_settings WHERE key = k;
    ELSIF jsonb_typeof(v) = 'number' AND (v #>> '{}') ~ '^\d+$' AND (v #>> '{}')::bigint BETWEEN r.min AND r.max THEN
      INSERT INTO public.platform_settings (key, value, updated_by, updated_at) VALUES (k, (v #>> '{}')::integer, a, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    ELSE
      RAISE EXCEPTION 'out of range' USING ERRCODE = '22023';
    END IF;
    n := n + 1;
  END LOOP;
  PERFORM aa_security.audit('PLATFORM_SETTINGS_SET', 'success', a, NULL, jsonb_build_object('settings', p_settings));
  RETURN n;
END $$;

/**
 * First Super Admin (auth/owner.ts:53). Works ONLY while no Super Admin exists; afterwards it refuses,
 * so a compromised runtime can never create a second one. (Production already has one.)
 */
CREATE OR REPLACE FUNCTION aa_security.owner_bootstrap(p_email text, p_name text, p_time_zone text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('aa_security.owner_bootstrap'));
  IF EXISTS (SELECT 1 FROM public.accounts WHERE role = 'superadmin') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.accounts (role, status, email, display_name, time_zone)
  VALUES ('superadmin', 'active', aa_security.clean_email(p_email), p_name, COALESCE(p_time_zone, 'Asia/Kolkata')) RETURNING accounts.id INTO id;
  PERFORM aa_security.audit('OWNER_CREATED', 'success', id, id, '{}');
  RETURN id;
END $$;

-- ================================================================== lock-only column on guardian_links
-- The application locks guardian rows (FOR SHARE), which needs UPDATE on one column. The runtime is
-- given UPDATE (status) for that alone; this trigger refuses any actual UPDATE by the runtime role,
-- so it cannot re-activate a revoked link (and so regain access to a child).
CREATE OR REPLACE FUNCTION aa_security.refuse_runtime_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user = 'aa_runtime' THEN
    RAISE EXCEPTION '% rows are locked by the application, never updated by it', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guardian_links_lock_only ON public.guardian_links;
CREATE TRIGGER guardian_links_lock_only BEFORE UPDATE ON public.guardian_links
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();
-- G-1 (found by the full runtime run): concept_diagram_author_lock() locks book_children rows.
DROP TRIGGER IF EXISTS book_children_lock_only ON public.book_children;
CREATE TRIGGER book_children_lock_only BEFORE UPDATE ON public.book_children
  FOR EACH ROW EXECUTE FUNCTION aa_security.refuse_runtime_update();

-- ================================================================== privileges
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aa_security FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT USAGE ON SCHEMA aa_security TO aa_runtime;
    GRANT EXECUTE ON FUNCTION
      aa_security.session_create(text, uuid), aa_security.session_lookup(text), aa_security.session_touch(text),
      aa_security.session_revoke(text), aa_security.session_revoke_account(uuid), aa_security.session_reauth_result(text, boolean),
      aa_security.mfa_enrol_start(text), aa_security.mfa_pending_secret(text), aa_security.mfa_enrol_confirm(text, text),
      aa_security.mfa_verify(text, text), aa_security.mfa_redeem_recovery(text, text), aa_security.recovery_codes_issue(text),
      aa_security.mfa_reset_own(text),
      aa_security.account_register(text, text, text, text, text), aa_security.account_confirm_email(text),
      aa_security.account_set_password_by_token(text, text, text), aa_security.account_change_own_password(text, text),
      aa_security.parent_create_child(text, text, text, text, text), aa_security.parent_set_child_password(text, uuid, text),
      aa_security.parent_set_child_paused(text, uuid, boolean), aa_security.parent_invite_teacher(text, text, text),
      aa_security.parent_teacher_invite_status(text, uuid, boolean, text),
      aa_security.admin_create_adult(text, text, text, text), aa_security.admin_update_contact(text, uuid, text, text),
      aa_security.admin_set_status(text, uuid, text, text), aa_security.admin_approve_teacher(text, uuid),
      aa_security.superadmin_create_admin(text, text, text, text[]), aa_security.superadmin_set_admin(text, uuid, text[], boolean),
      aa_security.superadmin_set_settings(text, jsonb), aa_security.owner_bootstrap(text, text, text)
    TO aa_runtime;
  END IF;
END $grants$;
