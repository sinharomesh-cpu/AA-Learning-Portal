-- PROPOSED, NOT AUTHORISED (DB-ROLE-2 §4.8 stage R-A): rollback of migration 0042 (provisional number).
-- Run by the table owner only, and only while the DB-ROLE-1 grants are still in force (the application before
-- DB-ROLE-2 must be running again first). Refuses, changing nothing, when data exists that only the database
-- key can read, because dropping aa_security would destroy that key:
--   * any mfa_factors.secret_enc sealed with aa_security.seal (re-sealed or enrolled after 0042);
--   * any recovery code created at or after 0042 was applied (hashed with the owner-only key).
-- In those cases the owner must first follow the documented recovery (re-enrolment, new recovery codes).
-- 0042 creates no triggers and changes no public table, so nothing outside aa_security / aa_crypto is touched.
DO $rb$
DECLARE
  applied timestamptz;
  sealed int := 0;
  r record;
BEGIN
  SELECT applied_at INTO applied FROM public.schema_migrations WHERE name = '0042_db_role2_security_functions.sql';
  IF applied IS NULL THEN
    RAISE EXCEPTION '0042 is not recorded as applied; nothing to roll back';
  END IF;
  FOR r IN SELECT secret_enc FROM public.mfa_factors LOOP
    BEGIN
      PERFORM aa_security.unseal(r.secret_enc);
      sealed := sealed + 1;
    EXCEPTION WHEN OTHERS THEN
      NULL; -- legacy format: not readable with the database key, which is the expected state
    END;
  END LOOP;
  IF sealed > 0 THEN
    RAISE EXCEPTION 'refused: % authenticator secret(s) are sealed with the database key', sealed;
  END IF;
  IF EXISTS (SELECT 1 FROM public.recovery_codes WHERE created_at >= applied) THEN
    RAISE EXCEPTION 'refused: recovery codes were issued by the database after 0042';
  END IF;
  DROP SCHEMA aa_security CASCADE;
  -- aa_crypto holds only pgcrypto, installed by 0042 for these functions.
  DROP EXTENSION IF EXISTS pgcrypto;
  DROP SCHEMA IF EXISTS aa_crypto;
  DELETE FROM public.schema_migrations WHERE name = '0042_db_role2_security_functions.sql';
END
$rb$;
