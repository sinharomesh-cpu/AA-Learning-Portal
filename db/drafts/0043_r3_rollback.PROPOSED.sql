-- PROPOSED rollback of migration 0043 (R-3 Admin MFA enrolment window; PO-22/30/32/33). NOT approved for execution
-- on any shared database: it runs only under its own gate (G-0043 rollback), after the 0046, 0045 and 0044
-- rollbacks if those are applied (reverse order). Run by the migration owner in ONE transaction (the runner, or
-- psql --single-transaction -v ON_ERROR_STOP=1), together with reverting the application to the pre-R-3 code.
-- Effect: drops the six 0043 functions and the enrolment_windows table, restores verbatim the five 0042 function
-- bodies that 0043 replaced, and deletes the schema_migrations row so 0043 can be re-applied.
-- Security note for the approver: afterwards Admin enrolment follows the 0042 rules again (no 24-hour window, no
-- 15-minute fresh sign-in, no Super Admin reopen or lost-factor replacement). Window records are dropped with the
-- table; their audit rows (MFA_ENROL_WINDOW_OPENED, MFA_ENROL_REFUSED, MFA_FACTOR_REPLACED) stay in audit_events.
-- No account, factor, recovery code or session is changed.
DROP FUNCTION aa_security.superadmin_replace_lost_factor(text, uuid, text, text, text, text, timestamptz);
DROP FUNCTION aa_security.superadmin_reopen_enrolment(text, uuid, timestamptz);
DROP FUNCTION aa_security.mfa_enrol_state(text, timestamptz);
DROP FUNCTION aa_security.stepup_code(uuid, bytea, text, timestamptz);
DROP FUNCTION aa_security.enrol_gate(uuid, bytea, timestamptz);
DROP FUNCTION aa_security.window_open(uuid, text, uuid, timestamptz, bytea);
DROP TABLE aa_security.enrolment_windows;

-- The five functions 0043 replaced: 0042 bodies, verbatim.
CREATE OR REPLACE FUNCTION aa_security.mfa_enrol_start(p_token text, p_now timestamptz) RETURNS bytea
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

CREATE OR REPLACE FUNCTION aa_security.mfa_pending_secret(p_token text, p_now timestamptz) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s record; f record;
BEGIN
  SELECT * INTO s FROM aa_security.live_session(p_token, aa_security.at(p_now));
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO f FROM public.mfa_factors WHERE account_id = s.account_id AND confirmed_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN aa_security.unseal(f.secret_enc);
END $$;

CREATE OR REPLACE FUNCTION aa_security.mfa_check(p_token text, p_code text, p_enrolment boolean, p_now timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE t timestamptz := aa_security.at(p_now); s record; f record; secret bytea; now_step bigint; st bigint;
        c text := regexp_replace(COALESCE(p_code, ''), '\s', '', 'g'); ok_step bigint; r text; acct uuid;
        fail_type constant text := CASE WHEN p_enrolment THEN 'MFA_ENROL_FAILED' ELSE 'MFA_FAILED' END;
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
    ELSE
      PERFORM aa_security.audit('PASSWORD_CHANGE', 'success', p_account, p_account, NULL, t);
    END IF;
  END IF;
  RETURN n = 1;
END $$;

DELETE FROM public.schema_migrations WHERE name = '0043_r3_admin_enrolment_window.sql';
