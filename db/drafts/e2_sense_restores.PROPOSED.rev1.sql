-- PROPOSED, REVISION 1 (NOT APPROVED, NOT A MIGRATION): DG-SAFE-4 Option B (PO approved the design
-- direction 28 Dec 2026 18:25 IST), audited restoration of WordNet senses hidden by the DG-SAFE review.
-- Separate SQL design revision, applied after e2_english_content.PROPOSED.rev4.sql. No migration number.
-- Never run on TEST, shared or production databases; executed only on throwaway local and CI databases.
--
-- What a restore is: permission for ONE word in ONE WordNet meaning group (synset) to be shown, after the
-- Super Admin has reviewed the hidden-sense disposition. It is keyed by word and sense (not by group),
-- because one group can mix a neutral word ("urine") with a rude one ("piss").
-- Precedence: a block always wins. A restore of a blocked word or sense is refused, and a block added
-- later hides the restored sense at once (english.active_restores() filters by english.is_blocked).
-- Traceability: every restore names the review decision it implements, as
-- 'DG-SAFE-v<version>:<synset>' (for example 'DG-SAFE-v3.1:14879875-n'), and must match its own synset.
-- REPLACE dispositions do not use this table: they become AA Pro core entries (english.core_entries).
-- Same controls as E-2 Rev 4: session + MFA + active Super Admin actor, definer functions with the trusted
-- search_path, writer marker as defence in depth, no DELETE or TRUNCATE, transactional audit, no PUBLIC
-- privileges, runtime grants only if aa_runtime exists.

CREATE TABLE english.sense_restores (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lemma          text NOT NULL CHECK (lemma ~ '^[a-z][a-z'' -]{0,39}$'),
  synset         text NOT NULL CHECK (synset ~ '^[0-9]{8}-[nvasr]$'),
  review_ref     text NOT NULL CHECK (review_ref ~ '^DG-SAFE-v[0-9]+(\.[0-9]+)?:[0-9]{8}-[nvasr]$'),
  reason         text NOT NULL CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 200),
  added_by       uuid NOT NULL REFERENCES public.accounts (id),
  added_at       timestamptz NOT NULL DEFAULT now(),
  retired_by     uuid REFERENCES public.accounts (id),
  retired_at     timestamptz,
  retire_reason  text CHECK (retire_reason IS NULL OR (retire_reason = btrim(retire_reason) AND char_length(retire_reason) BETWEEN 1 AND 200)),
  CONSTRAINT sense_restores_ref_matches CHECK (split_part(review_ref, ':', 2) = synset),
  CONSTRAINT sense_restores_retire_fields CHECK (
    (retired_by IS NULL) = (retired_at IS NULL) AND (retired_at IS NULL) = (retire_reason IS NULL))
);
-- One active restore per word and sense; a retired one can be followed by a new restore later.
CREATE UNIQUE INDEX sense_restores_one_active ON english.sense_restores (lemma, synset) WHERE retired_at IS NULL;

CREATE FUNCTION english.sense_restores_before_write() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sense restores are never deleted; retire them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  actor := english.content_writer();
  IF TG_OP = 'INSERT' THEN
    IF NEW.added_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'the restore must be made by the signed-in Super Admin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.retired_by IS NOT NULL OR NEW.retired_at IS NOT NULL OR NEW.retire_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a restore starts active' USING ERRCODE = 'check_violation';
    END IF;
    IF english.is_blocked(NEW.lemma, NEW.synset) THEN
      RAISE EXCEPTION 'this word or sense is blocked; a block always wins' USING ERRCODE = 'check_violation';
    END IF;
    NEW.added_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: only the one retirement.
  IF (NEW.id, NEW.lemma, NEW.synset, NEW.review_ref, NEW.reason, NEW.added_by, NEW.added_at)
       IS DISTINCT FROM (OLD.id, OLD.lemma, OLD.synset, OLD.review_ref, OLD.reason, OLD.added_by, OLD.added_at)
     OR OLD.retired_at IS NOT NULL OR NEW.retired_by IS DISTINCT FROM actor OR NEW.retire_reason IS NULL THEN
    RAISE EXCEPTION 'a restore cannot change, except to be retired once by the signed-in Super Admin'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.retired_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER sense_restores_before_write BEFORE INSERT OR UPDATE OR DELETE ON english.sense_restores
  FOR EACH ROW EXECUTE FUNCTION english.sense_restores_before_write();
CREATE TRIGGER sense_restores_no_truncate BEFORE TRUNCATE ON english.sense_restores
  FOR EACH STATEMENT EXECUTE FUNCTION english.content_no_truncate();

CREATE FUNCTION english.sense_restore_add(p_session bytea, p_lemma text, p_synset text, p_review_ref text, p_reason text)
  RETURNS uuid LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_session);
  new_id uuid;
BEGIN
  INSERT INTO english.sense_restores (lemma, synset, review_ref, reason, added_by)
  VALUES (p_lemma, p_synset, p_review_ref, p_reason, actor) RETURNING id INTO new_id;
  PERFORM english.content_audit(actor, 'ENGLISH_SENSE_RESTORED',
    jsonb_build_object('restore_id', new_id, 'lemma', p_lemma, 'synset', p_synset, 'review_ref', p_review_ref));
  PERFORM english.content_end_write();
  RETURN new_id;
END $$;

CREATE FUNCTION english.sense_restore_retire(p_session bytea, p_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_session);
BEGIN
  UPDATE english.sense_restores SET retired_by = actor, retire_reason = p_reason WHERE id = p_id AND retired_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only an active restore can be retired' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM english.content_audit(actor, 'ENGLISH_SENSE_RESTORE_RETIRED', jsonb_build_object('restore_id', p_id));
  PERFORM english.content_end_write();
END $$;

-- What the server may show: active restores whose word and sense are not blocked now.
CREATE FUNCTION english.active_restores() RETURNS TABLE (lemma text, synset text) LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
  SELECT r.lemma, r.synset FROM english.sense_restores r
  WHERE r.retired_at IS NULL AND NOT english.is_blocked(r.lemma, r.synset) ORDER BY 1, 2
$$;

-- The reviewer's list (every restore, any state). Super Admin session only.
CREATE FUNCTION english.sense_restores_for_review(p_session bytea) RETURNS SETOF english.sense_restores
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  ok boolean;
BEGIN
  SELECT true INTO ok FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
  WHERE s.id_hash = p_session AND octet_length(p_session) = 32 AND s.revoked_at IS NULL
    AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
    AND s.credential_version = a.credential_version AND s.mfa_verified_at IS NOT NULL
    AND a.role = 'superadmin' AND a.status = 'active';
  IF ok IS NULL THEN
    RAISE EXCEPTION 'only the Super Admin can review sense restores' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT * FROM english.sense_restores ORDER BY lemma, synset, added_at;
END $$;

REVOKE ALL ON english.sense_restores FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION english.sense_restores_before_write(), english.sense_restore_add(bytea, text, text, text, text),
  english.sense_restore_retire(bytea, uuid, text), english.active_restores(), english.sense_restores_for_review(bytea) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT EXECUTE ON FUNCTION english.sense_restore_add(bytea, text, text, text, text), english.sense_restore_retire(bytea, uuid, text),
      english.active_restores(), english.sense_restores_for_review(bytea) TO aa_runtime;
  END IF;
END $$;
