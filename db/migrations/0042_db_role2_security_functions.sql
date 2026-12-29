-- 0042 (PROVISIONAL NUMBER: the final number is assigned when the PO approves the merge, after the RD-1D
-- Stage 1 numbering). DB-ROLE-2 rev 2: protected functions for the sensitive identity-security tables
-- (PO-06, 29 Dec 2026). This migration ADDS functions only; it does not change any table privilege. Narrowing
-- the runtime grants (DB-ROLE-2c) is a separate, later migration.
--
-- Two tiers (DB-ROLE-2 integration plan, 29 Dec 2026):
--   P (privileged): Admin, Super Admin, platform settings and every MFA operation. The actor is resolved here
--     from the RAW session token (hashed as hashToken() does) of a live session; Admin and Super Admin
--     actions also need that session to have passed the security-code step. The stored hash never works.
--   O (ordinary account actions): sign-up, email confirmation, passwords, a parent's child management and
--     teacher invitations. The actor is an account id; the database enforces the relationships (guardian
--     link) and allowed transitions, and never changes role or permissions. Equivalent to token-keyed under
--     residual risk R-1 (the runtime can start a session for any account whose password it has checked).
-- Time: functions take the caller's time (the application passes `now`, as today) but refuse a time more than
-- the owner-configured tolerance (default 5 minutes) away from the database clock.
-- Audit: unchanged. The application keeps writing the same audit events in the same transactions.
-- Requires pgcrypto (Neon: supported). Every function: SECURITY DEFINER, fixed search_path with pg_temp last.

CREATE SCHEMA IF NOT EXISTS aa_crypto;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA aa_crypto;
REVOKE ALL ON SCHEMA aa_crypto FROM PUBLIC;
CREATE SCHEMA aa_security;
REVOKE ALL ON SCHEMA aa_security FROM PUBLIC;

-- ------------------------------------------------------------------ owner-only data (no grants)
CREATE TABLE aa_security.keys (
  purpose text PRIMARY KEY CHECK (purpose IN ('mfa_secret', 'recovery_code')),
  key     bytea NOT NULL CHECK (octet_length(key) = 32)
);
INSERT INTO aa_security.keys VALUES ('mfa_secret', aa_crypto.gen_random_bytes(32)), ('recovery_code', aa_crypto.gen_random_bytes(32));

CREATE TABLE aa_security.settings (key text PRIMARY KEY, value interval NOT NULL);
-- Test hook: a test server's admin role may carry aa.test_clock_tolerance (fixed-date test suites). A
-- production migration session never has it, so the tolerance is 5 minutes there. The runtime cannot
-- change this table.
INSERT INTO aa_security.settings
VALUES ('clock_tolerance', COALESCE(NULLIF(current_setting('aa.test_clock_tolerance', true), '')::interval, interval '5 minutes'));

CREATE TABLE aa_security.session_policy (
  role text PRIMARY KEY, idle_minutes int NOT NULL CHECK (idle_minutes > 0), absolute_minutes int NOT NULL CHECK (absolute_minutes > 0)
);
-- Same values as SESSION_POLICY in src/server/auth/sessions.ts (OC-35).
INSERT INTO aa_security.session_policy VALUES
  ('student', 60, 720), ('parent', 120, 720), ('teacher', 120, 720), ('admin', 30, 480), ('superadmin', 30, 480);

CREATE TABLE aa_security.setting_ranges (key text PRIMARY KEY, min int NOT NULL, max int NOT NULL, CHECK (min <= max));
-- Same ranges as SETTING_RANGES (files/limits.ts), RATE_LIMIT_RANGES (lib/rateNegotiation.ts) and the pricing switch.
INSERT INTO aa_security.setting_ranges VALUES
  ('file_uploads_per_day', 1, 1000), ('file_mb_per_account', 1, 1000), ('database_allowance_mb', 100, 100000),
  ('storage_warn_percent', 10, 95), ('storage_stop_percent', 20, 98),
  ('rate_active_per_parent', 1, 50), ('rate_new_per_day', 1, 100), ('pricing_model_v2', 1, 1);

CREATE TABLE aa_security.mfa_failures (
  account_id uuid NOT NULL REFERENCES public.accounts (id) ON DELETE CASCADE,
  at timestamptz NOT NULL
);
CREATE INDEX mfa_failures_account ON aa_security.mfa_failures (account_id, at DESC);

-- ------------------------------------------------------------------ internal helpers (no grants)
CREATE FUNCTION aa_security.token_hash(p_token text) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp AS $$ SELECT pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) $$;

/** The caller's time, refused if further than the configured tolerance from the database clock. */
CREATE FUNCTION aa_security.at(p_now timestamptz) RETURNS timestamptz LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE tol interval;
BEGIN
  IF p_now IS NULL THEN RETURN pg_catalog.now(); END IF;
  SELECT value INTO tol FROM aa_security.settings WHERE key = 'clock_tolerance';
  IF abs(extract(epoch FROM (p_now - pg_catalog.now()))) > extract(epoch FROM tol) THEN
    RAISE EXCEPTION 'time out of range' USING ERRCODE = '22023';
  END IF;
  RETURN p_now;
END $$;

/** The live session for a raw token, with loadSession()'s session rules. Locks the session row. */
CREATE FUNCTION aa_security.live_session(p_token text, p_now timestamptz)
RETURNS TABLE (id_hash bytea, account_id uuid, role text, status text, mfa_verified_at timestamptz,
               reauthenticated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 200 THEN RETURN; END IF;
  RETURN QUERY
    SELECT s.id_hash, s.account_id, a.role, a.status, s.mfa_verified_at, s.reauthenticated_at
    FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
    WHERE s.id_hash = aa_security.token_hash(p_token) AND s.revoked_at IS NULL
      AND s.idle_expires_at > p_now AND s.absolute_expires_at > p_now
      AND s.credential_version = a.credential_version
      AND (a.status = 'active' OR (a.status = 'pending_approval' AND a.role = 'teacher'))
    FOR UPDATE OF s;
END $$;

/** Tier P actor: an active Admin or Super Admin whose session passed the security-code step. 42501 otherwise. */
CREATE FUNCTION aa_security.actor(p_token text, p_permission text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s record; perms text[];
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, p_now);
  IF NOT FOUND OR s.status <> 'active' OR s.role NOT IN ('admin', 'superadmin') OR s.mfa_verified_at IS NULL
     OR (p_permission = 'superadmin' AND s.role <> 'superadmin') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF s.role = 'admin' THEN
    SELECT permissions INTO perms FROM public.admin_permissions WHERE account_id = s.account_id;
    IF perms IS NULL OR NOT (p_permission = ANY (perms)) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN s.account_id;
END $$;

CREATE FUNCTION aa_security.totp(p_secret bytea, p_step bigint) RETURNS int LANGUAGE plpgsql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp AS $$
DECLARE h bytea; o int;
BEGIN
  h := aa_crypto.hmac(int8send(p_step), p_secret, 'sha1');
  o := get_byte(h, 19) & 15;
  RETURN (((get_byte(h, o) & 127)::bigint << 24) | (get_byte(h, o + 1) << 16) | (get_byte(h, o + 2) << 8) | get_byte(h, o + 3)) % 1000000;
END $$;

CREATE FUNCTION aa_security.key_for(p_purpose text) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$ SELECT key FROM aa_security.keys WHERE purpose = p_purpose $$;
CREATE FUNCTION aa_security.seal(p_secret bytea) RETURNS bytea LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT aa_crypto.pgp_sym_encrypt_bytea(p_secret, encode(aa_security.key_for('mfa_secret'), 'hex'), 'cipher-algo=aes256') $$;
CREATE FUNCTION aa_security.unseal(p_sealed bytea) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT aa_crypto.pgp_sym_decrypt_bytea(p_sealed, encode(aa_security.key_for('mfa_secret'), 'hex')) $$;
CREATE FUNCTION aa_security.recovery_hash(p_code text) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT aa_crypto.hmac(convert_to(regexp_replace(upper(p_code), '[^A-Z0-9]', '', 'g'), 'UTF8'), aa_security.key_for('recovery_code'), 'sha256') $$;

/** A wrong code: counted on the session (5 sign it out) and on the account (10 in 15 minutes lock it). */
CREATE FUNCTION aa_security.mfa_fail(p_id_hash bytea, p_account uuid, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int; locked boolean;
BEGIN
  INSERT INTO aa_security.mfa_failures VALUES (p_account, p_now);
  SELECT count(*) >= 10 INTO locked FROM aa_security.mfa_failures WHERE account_id = p_account AND at > p_now - interval '15 minutes';
  UPDATE public.sessions SET mfa_failures = mfa_failures + 1,
         revoked_at = CASE WHEN mfa_failures + 1 >= 5 OR locked THEN p_now ELSE revoked_at END
   WHERE id_hash = p_id_hash AND revoked_at IS NULL RETURNING mfa_failures INTO n;
  RETURN CASE WHEN n IS NULL OR n >= 5 OR locked THEN 'signed_out' ELSE 'wrong_code' END;
END $$;

-- ================================================================== sessions (granted)
/** Starts a session for an account the application has signed in. Never MFA-verified at start. */
CREATE FUNCTION aa_security.session_create(p_token text, p_account uuid, p_now timestamptz) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a record; pol record; abs_exp timestamptz;
BEGIN
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 200 THEN RAISE EXCEPTION 'invalid token' USING ERRCODE = '22023'; END IF;
  SELECT id, role, status, credential_version INTO a FROM public.accounts WHERE id = p_account;
  IF NOT FOUND OR NOT (a.status = 'active' OR (a.status = 'pending_approval' AND a.role = 'teacher')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO pol FROM aa_security.session_policy WHERE role = a.role;
  abs_exp := t + make_interval(mins => pol.absolute_minutes);
  INSERT INTO public.sessions (id_hash, account_id, credential_version, created_at, last_seen_at, idle_expires_at,
                               absolute_expires_at, reauthenticated_at, mfa_verified_at)
  VALUES (aa_security.token_hash(p_token), a.id, a.credential_version, t, t,
          LEAST(t + make_interval(mins => pol.idle_minutes), abs_exp), abs_exp, t, NULL);
  RETURN abs_exp;
END $$;

/** The session for a raw token, for loadSession() to join with the account (one round trip). */
CREATE FUNCTION aa_security.session_lookup(p_token text, p_now timestamptz)
RETURNS TABLE (account_id uuid, created_at timestamptz, last_seen_at timestamptz, absolute_expires_at timestamptz,
               reauthenticated_at timestamptz, mfa_verified_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now);
BEGIN
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 200 THEN RETURN; END IF;
  RETURN QUERY
    SELECT s.account_id, s.created_at, s.last_seen_at, s.absolute_expires_at, s.reauthenticated_at, s.mfa_verified_at
    FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
    WHERE s.id_hash = aa_security.token_hash(p_token) AND s.revoked_at IS NULL
      AND s.idle_expires_at > t AND s.absolute_expires_at > t AND s.credential_version = a.credential_version;
END $$;

/** Extends the idle expiry (per role policy), never past the absolute expiry. */
CREATE FUNCTION aa_security.session_touch(p_token text, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now);
BEGIN
  UPDATE public.sessions s SET last_seen_at = t,
         idle_expires_at = LEAST(s.absolute_expires_at, t + make_interval(mins => p.idle_minutes))
    FROM public.accounts a, aa_security.session_policy p
   WHERE s.id_hash = aa_security.token_hash(p_token) AND s.revoked_at IS NULL AND a.id = s.account_id AND p.role = a.role;
END $$;

CREATE FUNCTION aa_security.session_revoke(p_token text, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions SET revoked_at = aa_security.at(p_now) WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL;
END $$;

/** Ending sessions only reduces access (R-4). */
CREATE FUNCTION aa_security.session_revoke_account(p_account uuid, p_now timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int;
BEGIN
  UPDATE public.sessions SET revoked_at = aa_security.at(p_now) WHERE account_id = p_account AND revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

/** A password re-check the application made (Argon2; R-2). Success resets the counter; returns failures, or NULL. */
CREATE FUNCTION aa_security.session_reauth(p_token text, p_ok boolean, p_now timestamptz) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); n int;
BEGIN
  IF p_ok THEN
    UPDATE public.sessions SET reauthenticated_at = t, reauth_failures = 0
     WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL RETURNING reauth_failures INTO n;
  ELSE
    UPDATE public.sessions SET reauth_failures = reauth_failures + 1,
           revoked_at = CASE WHEN reauth_failures + 1 >= 5 THEN t ELSE revoked_at END
     WHERE id_hash = aa_security.token_hash(p_token) AND revoked_at IS NULL RETURNING reauth_failures INTO n;
  END IF;
  RETURN n;
END $$;

-- ================================================================== MFA (tier P, granted)
/** Starts (or restarts) enrolment for the session's Admin / Super Admin. The secret is returned once; NULL if enrolled. */
CREATE FUNCTION aa_security.mfa_enrol_start(p_token text, p_now timestamptz) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; secret bytea := aa_crypto.gen_random_bytes(20);
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND OR s.role NOT IN ('admin', 'superadmin') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NOT NULL) THEN RETURN NULL; END IF;
  INSERT INTO public.mfa_factors (account_id, secret_enc, created_at) VALUES (s.account_id, aa_security.seal(secret), t)
  ON CONFLICT (account_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, created_at = EXCLUDED.created_at, last_time_step = NULL
   WHERE public.mfa_factors.confirmed_at IS NULL;
  RETURN secret;
END $$;

/** The unconfirmed secret again (the page is shown again after a wrong code); never a confirmed one. */
CREATE FUNCTION aa_security.mfa_pending_secret(p_token text, p_now timestamptz) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s record; f record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, aa_security.at(p_now));
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN aa_security.unseal(f.secret_enc);
END $$;

/**
 * Checks a 6-digit code for the session's account: RFC 6238 SHA-1, 30 s steps, two steps either side, each step
 * once. p_enrolment true confirms a pending factor, false needs a confirmed one. On success the session is marked
 * verified. Returns 'ok', 'wrong_code' or 'signed_out' (5 wrong in the session, or the account locked: 10 wrong in
 * 15 minutes). A signed-out session or one not found returns 'signed_out'.
 */
CREATE FUNCTION aa_security.mfa_check(p_token text, p_code text, p_enrolment boolean, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; f record; secret bytea; now_step bigint; st bigint;
        c text := regexp_replace(COALESCE(p_code, ''), '\s', '', 'g'); ok_step bigint;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF (SELECT count(*) FROM aa_security.mfa_failures WHERE account_id = s.account_id AND at > t - interval '15 minutes') >= 10 THEN
    UPDATE public.sessions SET revoked_at = t WHERE id_hash = s.id_hash;
    RETURN 'signed_out';
  END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id FOR UPDATE;
  IF FOUND AND (f.confirmed_at IS NULL) = p_enrolment AND c ~ '^\d{6}$' THEN
    secret := aa_security.unseal(f.secret_enc);
    now_step := floor(extract(epoch FROM t) / 30)::bigint;
    FOR st IN now_step - 2 .. now_step + 2 LOOP
      IF (f.last_time_step IS NULL OR st > f.last_time_step) AND aa_security.totp(secret, st) = c::int THEN ok_step := st; EXIT; END IF;
    END LOOP;
  END IF;
  IF ok_step IS NULL THEN RETURN aa_security.mfa_fail(s.id_hash, s.account_id, t); END IF;
  UPDATE public.mfa_factors SET last_time_step = ok_step, confirmed_at = COALESCE(confirmed_at, t) WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = t, mfa_failures = 0 WHERE id_hash = s.id_hash;
  RETURN 'ok';
END $$;

/** A one-time recovery code instead of the app. Returns 'ok', 'wrong_code' or 'signed_out'. */
CREATE FUNCTION aa_security.mfa_redeem_recovery(p_token text, p_code text, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; used uuid;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND THEN RETURN 'signed_out'; END IF;
  IF (SELECT count(*) FROM aa_security.mfa_failures WHERE account_id = s.account_id AND at > t - interval '15 minutes') >= 10 THEN
    UPDATE public.sessions SET revoked_at = t WHERE id_hash = s.id_hash;
    RETURN 'signed_out';
  END IF;
  IF EXISTS (SELECT 1 FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NOT NULL) THEN
    UPDATE public.recovery_codes SET used_at = t
     WHERE account_id = s.account_id AND used_at IS NULL AND code_hash = aa_security.recovery_hash(COALESCE(p_code, ''))
    RETURNING id INTO used;
  END IF;
  IF used IS NULL THEN RETURN aa_security.mfa_fail(s.id_hash, s.account_id, t); END IF;
  UPDATE public.sessions SET mfa_verified_at = t, mfa_failures = 0 WHERE id_hash = s.id_hash;
  RETURN 'ok';
END $$;

/** Ten new recovery codes for the session's account, shown once; needs a code check in the last 10 minutes. */
CREATE FUNCTION aa_security.recovery_codes_issue(p_token text, p_now timestamptz) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; codes text[] := '{}'; c text; b bytea; i int; j int;
        alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- pragma: allowlist secret (code alphabet, not a secret)
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND OR s.role NOT IN ('admin', 'superadmin') OR s.mfa_verified_at IS NULL OR s.mfa_verified_at < t - interval '10 minutes' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.recovery_codes WHERE account_id = s.account_id;
  FOR i IN 1 .. 10 LOOP
    b := aa_crypto.gen_random_bytes(8); c := '';
    FOR j IN 0 .. 7 LOOP c := c || substr(alphabet, (get_byte(b, j) % 32) + 1, 1); END LOOP;
    c := substr(c, 1, 4) || '-' || substr(c, 5, 4);
    INSERT INTO public.recovery_codes (account_id, code_hash, created_at) VALUES (s.account_id, aa_security.recovery_hash(c), t);
    codes := codes || c;
  END LOOP;
  RETURN codes;
END $$;

/** Removes the session account's own authenticator (after a recent code check); every session must set up again. */
CREATE FUNCTION aa_security.mfa_reset_own(p_token text, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, t);
  IF NOT FOUND OR s.mfa_verified_at IS NULL OR s.mfa_verified_at < t - interval '10 minutes' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mfa_factors WHERE account_id = s.account_id;
  UPDATE public.sessions SET mfa_verified_at = NULL WHERE account_id = s.account_id AND revoked_at IS NULL;
END $$;

-- ================================================================== accounts (tier O, granted)
CREATE FUNCTION aa_security.argon2id(p_hash text) RETURNS boolean LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp AS $$ SELECT p_hash IS NOT NULL AND p_hash ~ '^\$argon2id\$' $$;

/** Self-registration: a parent or teacher waiting for the email link. */
CREATE FUNCTION aa_security.account_register(p_role text, p_email text, p_name text, p_hash text, p_tz text, p_now timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); new_id uuid;
BEGIN
  IF p_role NOT IN ('parent', 'teacher') OR NOT aa_security.argon2id(p_hash) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name, password_hash, time_zone, created_at, updated_at)
  VALUES (p_role, 'pending_email', p_email, p_name, p_hash, p_tz, t, t) RETURNING accounts.id INTO new_id;
  RETURN new_id;
END $$;

/** After the application consumed an email_verify token: parents become active, teachers wait for approval. */
CREATE FUNCTION aa_security.account_confirm_email(p_account uuid, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); r text;
BEGIN
  UPDATE public.accounts SET email_verified_at = t, status = CASE WHEN role = 'teacher' THEN 'pending_approval' ELSE 'active' END
   WHERE id = p_account AND status = 'pending_email' AND role IN ('parent', 'teacher') RETURNING role INTO r;
  RETURN r;
END $$;

/** A new password (token flows or a signed-in change). Never changes role, status or permissions. */
CREATE FUNCTION aa_security.account_set_password(p_account uuid, p_hash text, p_verify_email boolean, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); n int;
BEGIN
  IF NOT aa_security.argon2id(p_hash) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET password_hash = p_hash, credential_version = credential_version + 1,
         email_verified_at = CASE WHEN p_verify_email THEN COALESCE(email_verified_at, t) ELSE email_verified_at END
   WHERE id = p_account AND role <> 'student';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

/** The first Super Admin. Works only while no Super Admin exists. */
CREATE FUNCTION aa_security.owner_bootstrap(p_email text, p_name text, p_tz text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); new_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('aa_security.owner_bootstrap'));
  IF EXISTS (SELECT 1 FROM public.accounts WHERE role = 'superadmin') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name, time_zone, created_at, updated_at)
  VALUES ('superadmin', 'active', p_email, p_name, p_tz, t, t) RETURNING accounts.id INTO new_id;
  RETURN new_id;
END $$;

-- ================================================================== parents and children (tier O, granted)
CREATE FUNCTION aa_security.guardian_ok(p_parent uuid, p_child uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.guardian_links g JOIN public.accounts p ON p.id = g.parent_id AND p.role = 'parent' AND p.status = 'active'
                 JOIN public.accounts c ON c.id = g.student_id AND c.role = 'student'
                 WHERE g.parent_id = p_parent AND g.student_id = p_child AND g.status = 'active') $$;

/** A parent adds a child: the student account and the guardian link together. */
CREATE FUNCTION aa_security.parent_create_child(p_parent uuid, p_username text, p_name text, p_hash text, p_tz text, p_now timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); new_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_parent AND role = 'parent' AND status = 'active') OR NOT aa_security.argon2id(p_hash) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.accounts (role, status, username, display_name, password_hash, time_zone, created_at, updated_at)
  VALUES ('student', 'active', p_username, p_name, p_hash, p_tz, t, t) RETURNING accounts.id INTO new_id;
  INSERT INTO public.guardian_links (parent_id, student_id, created_at) VALUES (p_parent, new_id, t);
  RETURN new_id;
END $$;

CREATE FUNCTION aa_security.child_set_password(p_parent uuid, p_child uuid, p_hash text, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM aa_security.at(p_now);
  IF NOT aa_security.guardian_ok(p_parent, p_child) OR NOT aa_security.argon2id(p_hash) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET password_hash = p_hash, credential_version = credential_version + 1 WHERE id = p_child;
END $$;

CREATE FUNCTION aa_security.child_set_paused(p_parent uuid, p_child uuid, p_paused boolean, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM aa_security.at(p_now);
  IF NOT aa_security.guardian_ok(p_parent, p_child) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE public.accounts SET status = CASE WHEN p_paused THEN 'suspended' ELSE 'active' END
   WHERE id = p_child AND status IN ('active', 'suspended');
END $$;

/** A parent names a new teacher: waiting for approval, no password. */
CREATE FUNCTION aa_security.parent_invite_teacher(p_parent uuid, p_email text, p_name text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); new_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_parent AND role = 'parent' AND status = 'active') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.accounts (role, status, email, display_name, created_at, updated_at)
  VALUES ('teacher', 'pending_approval', p_email, p_name, t, t) RETURNING accounts.id INTO new_id;
  RETURN new_id;
END $$;

/**
 * An invited teacher who never set a password: withdrawn (pending_approval -> deactivated with the reason, by
 * the inviting parent) or re-opened (that withdrawal undone, by a parent naming the same email again).
 */
CREATE FUNCTION aa_security.teacher_invite_status(p_parent uuid, p_teacher uuid, p_withdraw boolean, p_reason text, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int;
BEGIN
  PERFORM aa_security.at(p_now);
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_parent AND role = 'parent' AND status = 'active') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_withdraw THEN
    UPDATE public.accounts a SET status = 'deactivated', status_reason = p_reason
     WHERE a.id = p_teacher AND a.role = 'teacher' AND a.status = 'pending_approval' AND a.password_hash IS NULL
       AND EXISTS (SELECT 1 FROM public.teacher_profiles tp WHERE tp.account_id = a.id AND tp.origin = 'parent_added' AND tp.added_by_parent_id = p_parent);
  ELSE
    UPDATE public.accounts a SET status = 'pending_approval', status_reason = NULL
     WHERE a.id = p_teacher AND a.role = 'teacher' AND a.status = 'deactivated' AND a.status_reason = p_reason AND a.password_hash IS NULL
       AND EXISTS (SELECT 1 FROM public.teacher_profiles tp WHERE tp.account_id = a.id AND tp.origin = 'parent_added');
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

-- ================================================================== Admin (tier P, granted)
/** A parent or teacher created by an Admin with 'accounts' (or the Super Admin). */
CREATE FUNCTION aa_security.admin_create_adult(p_token text, p_role text, p_email text, p_name text, p_now timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); new_id uuid;
BEGIN
  PERFORM aa_security.actor(p_token, 'accounts', t);
  IF p_role NOT IN ('parent', 'teacher') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name, created_at, updated_at)
  VALUES (p_role, CASE WHEN p_role = 'teacher' THEN 'pending_approval' ELSE 'active' END, p_email, p_name, t, t)
  RETURNING accounts.id INTO new_id;
  RETURN new_id;
END $$;

CREATE FUNCTION aa_security.admin_update_contact(p_token text, p_account uuid, p_name text, p_email text, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int;
BEGIN
  PERFORM aa_security.actor(p_token, 'accounts', aa_security.at(p_now));
  UPDATE public.accounts SET display_name = p_name, email = p_email WHERE id = p_account AND role IN ('parent', 'teacher');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

/**
 * Deactivate (any status -> deactivated, with a reason, signing the account out) or reactivate (deactivated or
 * suspended -> active, pending_approval for an unapproved teacher, or pending_email). Parents and teachers only.
 */
CREATE FUNCTION aa_security.admin_set_status(p_token text, p_account uuid, p_status text, p_reason text, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); n int;
BEGIN
  PERFORM aa_security.actor(p_token, 'accounts', t);
  IF p_status = 'deactivated' THEN
    UPDATE public.accounts SET status = 'deactivated', status_reason = p_reason WHERE id = p_account AND role IN ('parent', 'teacher');
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 1 THEN PERFORM aa_security.session_revoke_account(p_account, t); END IF;
  ELSIF p_status IN ('active', 'pending_approval', 'pending_email') THEN
    UPDATE public.accounts SET status = p_status, status_reason = NULL
     WHERE id = p_account AND role IN ('parent', 'teacher') AND status IN ('deactivated', 'suspended')
       AND (p_status <> 'pending_approval' OR role = 'teacher');
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023';
  END IF;
  RETURN n = 1;
END $$;

/** Teacher approval ('teacher_approvals'): pending_approval -> active only. */
CREATE FUNCTION aa_security.admin_approve_teacher(p_token text, p_teacher uuid, p_now timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n int;
BEGIN
  PERFORM aa_security.actor(p_token, 'teacher_approvals', aa_security.at(p_now));
  UPDATE public.accounts SET status = 'active' WHERE id = p_teacher AND role = 'teacher' AND status = 'pending_approval';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

-- ================================================================== Super Admin (tier P, granted)
CREATE FUNCTION aa_security.superadmin_create_admin(p_token text, p_email text, p_name text, p_permissions text[], p_now timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'superadmin', t); new_id uuid;
BEGIN
  IF COALESCE(cardinality(p_permissions), 0) = 0 THEN RAISE EXCEPTION 'no permissions' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.accounts (role, status, email, display_name, created_at, updated_at)
  VALUES ('admin', 'active', p_email, p_name, t, t) RETURNING accounts.id INTO new_id;
  INSERT INTO public.admin_permissions (account_id, permissions, granted_by, updated_at) VALUES (new_id, p_permissions, a, t);
  RETURN new_id;
END $$;

/** Permissions and active state of an Admin. Returns the previous status, or NULL when there is no such Admin. */
CREATE FUNCTION aa_security.superadmin_set_admin(p_token text, p_admin uuid, p_permissions text[], p_active boolean, p_now timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'superadmin', t); old text;
BEGIN
  SELECT status INTO old FROM public.accounts WHERE id = p_admin AND role = 'admin' FOR UPDATE;
  IF old IS NULL THEN RETURN NULL; END IF;
  IF p_active AND COALESCE(cardinality(p_permissions), 0) = 0 THEN RAISE EXCEPTION 'no permissions' USING ERRCODE = '22023'; END IF;
  UPDATE public.admin_permissions SET permissions = COALESCE(p_permissions, '{}'), granted_by = a, updated_at = t WHERE account_id = p_admin;
  IF old <> (CASE WHEN p_active THEN 'active' ELSE 'deactivated' END) THEN
    UPDATE public.accounts SET status = CASE WHEN p_active THEN 'active' ELSE 'deactivated' END WHERE id = p_admin;
    IF NOT p_active THEN PERFORM aa_security.session_revoke_account(p_admin, t); END IF;
  END IF;
  RETURN old;
END $$;

/** One platform setting: allowlisted key, value in range; NULL removes the row. Super Admin only. */
CREATE FUNCTION aa_security.superadmin_set_setting(p_token text, p_key text, p_value int, p_now timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); a uuid := aa_security.actor(p_token, 'superadmin', t); r record;
BEGIN
  SELECT * INTO r FROM aa_security.setting_ranges WHERE key = p_key;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown setting' USING ERRCODE = '22023'; END IF;
  IF p_value IS NULL THEN
    DELETE FROM public.platform_settings WHERE key = p_key;
  ELSIF p_value BETWEEN r.min AND r.max THEN
    INSERT INTO public.platform_settings (key, value, updated_by, updated_at) VALUES (p_key, p_value, a, t)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
  ELSE
    RAISE EXCEPTION 'out of range' USING ERRCODE = '22023';
  END IF;
END $$;

-- ================================================================== privileges
REVOKE ALL ON ALL TABLES IN SCHEMA aa_security FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aa_security FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT USAGE ON SCHEMA aa_security TO aa_runtime;
    GRANT EXECUTE ON FUNCTION
      aa_security.session_create(text, uuid, timestamptz), aa_security.session_lookup(text, timestamptz),
      aa_security.session_touch(text, timestamptz), aa_security.session_revoke(text, timestamptz),
      aa_security.session_revoke_account(uuid, timestamptz), aa_security.session_reauth(text, boolean, timestamptz),
      aa_security.mfa_enrol_start(text, timestamptz), aa_security.mfa_pending_secret(text, timestamptz),
      aa_security.mfa_check(text, text, boolean, timestamptz), aa_security.mfa_redeem_recovery(text, text, timestamptz),
      aa_security.recovery_codes_issue(text, timestamptz), aa_security.mfa_reset_own(text, timestamptz),
      aa_security.account_register(text, text, text, text, text, timestamptz), aa_security.account_confirm_email(uuid, timestamptz),
      aa_security.account_set_password(uuid, text, boolean, timestamptz), aa_security.owner_bootstrap(text, text, text, timestamptz),
      aa_security.parent_create_child(uuid, text, text, text, text, timestamptz), aa_security.child_set_password(uuid, uuid, text, timestamptz),
      aa_security.child_set_paused(uuid, uuid, boolean, timestamptz), aa_security.parent_invite_teacher(uuid, text, text, timestamptz),
      aa_security.teacher_invite_status(uuid, uuid, boolean, text, timestamptz),
      aa_security.admin_create_adult(text, text, text, text, timestamptz), aa_security.admin_update_contact(text, uuid, text, text, timestamptz),
      aa_security.admin_set_status(text, uuid, text, text, timestamptz), aa_security.admin_approve_teacher(text, uuid, timestamptz),
      aa_security.superadmin_create_admin(text, text, text, text[], timestamptz),
      aa_security.superadmin_set_admin(text, uuid, text[], boolean, timestamptz),
      aa_security.superadmin_set_setting(text, text, int, timestamptz)
    TO aa_runtime;
  END IF;
END $grants$;
