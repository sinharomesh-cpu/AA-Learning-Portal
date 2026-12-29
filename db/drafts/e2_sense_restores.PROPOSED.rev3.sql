-- PROPOSED, REVISION 3 (NOT APPROVED, NOT A MIGRATION): DG-SAFE-4 sense restores. Revision 2 (re-recorded
-- below) with ONLY the F-1 change: actor and reviewer functions take the raw session token (text). Applied after
-- e2_english_content.PROPOSED.rev5.sql. No migration number. Never run on TEST, shared or production databases.
--
-- PROPOSED, REVISION 2 (NOT APPROVED, NOT A MIGRATION): DG-SAFE-4 Option B (PO approved the design
-- direction 28 Dec 2026 18:25 IST), audited restoration of WordNet senses hidden by the DG-SAFE review.
-- Supersedes revision 1 (77aaa0aa...). Applied after e2_english_content.PROPOSED.rev5.sql. No migration number.
-- Never run on TEST, shared or production databases; executed only on throwaway local and CI databases.
--
-- Revision 2 (BA review 28 Dec 21:46 IST):
-- [A] AUTHORITATIVE REVIEW REFERENCE. A trusted, owner-loaded, immutable manifest of every hidden
--     (lemma, synset) pair and its pair disposition, per pinned DG-SAFE version. The loader recomputes the
--     manifest's SHA-256 from the rows and refuses a mismatch. A restore names its review version and is tied
--     by FOREIGN KEY to the exact manifest row (so the version exists, the synset is in it and the lemma
--     belongs to that synset), and the trigger requires the pair disposition to be RESTORE.
-- [C] BLOCK-LIFT LIFECYCLE (chosen behaviour, documented): adding a block RETIRES every active restore it
--     covers, in the same transaction, recorded and audited as retired by the Super Admin who added the
--     block. Lifting the block later does NOT bring an old restore back: a fresh restore (new Super Admin
--     decision, new audit event) is required.
-- Unchanged from revision 1: Super Admin + MFA session actor, word + sense keying, active/retired lifecycle,
-- no DELETE/TRUNCATE, transactional audit, block precedence at read time, definer functions with the
-- trusted search_path, no PUBLIC privileges, runtime grants only if aa_runtime exists.

-- ------------------------------------------------------------------ [A] trusted review manifest
CREATE TABLE english.review_versions (
  version          text PRIMARY KEY CHECK (version ~ '^DG-SAFE-v[0-9]+(\.[0-9]+){0,2}$'),
  manifest_sha256  text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  source_commit    text NOT NULL CHECK (source_commit ~ '^[0-9a-f]{40}$'),
  pair_count       int NOT NULL CHECK (pair_count > 0),
  loaded_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE english.review_manifest (
  version          text NOT NULL REFERENCES english.review_versions (version),
  -- Same word filter as the DG-SAFE build (a lowercase start; phrases may keep capitals, e.g. "sweet Fanny Adams").
  lemma            text NOT NULL CHECK (lemma ~ '^[a-z][A-Za-z'' -]{0,39}$'),
  synset           text NOT NULL CHECK (synset ~ '^[0-9]{8}-[nvasr]$'),
  pair_disposition text NOT NULL CHECK (pair_disposition IN ('RESTORE', 'REPLACE', 'REVIEW_LATER', 'KEEP_HIDDEN')),
  PRIMARY KEY (version, lemma, synset)
);
CREATE TYPE english.review_manifest_row AS (lemma text, synset text, pair_disposition text);

CREATE FUNCTION english.review_frozen() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND current_setting('aa.review_load', true) = txid_current()::text THEN
    RETURN NEW;  -- only inside english.review_version_load, in its own transaction
  END IF;
  RAISE EXCEPTION 'the DG-SAFE review manifest is pinned: it is loaded once per version and never changed'
    USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER review_versions_frozen BEFORE INSERT OR UPDATE OR DELETE ON english.review_versions
  FOR EACH ROW EXECUTE FUNCTION english.review_frozen();
CREATE TRIGGER review_manifest_frozen BEFORE INSERT OR UPDATE OR DELETE ON english.review_manifest
  FOR EACH ROW EXECUTE FUNCTION english.review_frozen();
CREATE TRIGGER review_versions_no_truncate BEFORE TRUNCATE ON english.review_versions
  FOR EACH STATEMENT EXECUTE FUNCTION english.review_frozen();
CREATE TRIGGER review_manifest_no_truncate BEFORE TRUNCATE ON english.review_manifest
  FOR EACH STATEMENT EXECUTE FUNCTION english.review_frozen();

-- Owner-only loader (no runtime grant). The rows must reproduce the pinned manifest file byte for byte:
-- header "lemma,synset,pair_disposition" then one "lemma,synset,disposition" line per row, CRLF endings,
-- in the given order. Anything else is refused and nothing is loaded.
CREATE FUNCTION english.review_version_load(p_version text, p_sha256 text, p_commit text, p_rows english.review_manifest_row[])
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  computed text;
BEGIN
  SELECT encode(sha256(convert_to('lemma,synset,pair_disposition' || chr(13) || chr(10) ||
           string_agg(r.lemma || ',' || r.synset || ',' || r.pair_disposition || chr(13) || chr(10), '' ORDER BY o), 'UTF8')), 'hex')
    INTO computed FROM unnest(p_rows) WITH ORDINALITY AS r(lemma, synset, pair_disposition, o);
  IF computed IS DISTINCT FROM p_sha256 THEN
    RAISE EXCEPTION 'review manifest checksum mismatch: nothing loaded' USING ERRCODE = 'data_exception';
  END IF;
  PERFORM set_config('aa.review_load', txid_current()::text, true);
  INSERT INTO english.review_versions (version, manifest_sha256, source_commit, pair_count)
  VALUES (p_version, p_sha256, p_commit, cardinality(p_rows));
  INSERT INTO english.review_manifest (version, lemma, synset, pair_disposition)
  SELECT p_version, r.lemma, r.synset, r.pair_disposition FROM unnest(p_rows) AS r;
  PERFORM set_config('aa.review_load', '', true);
END $$;

-- ------------------------------------------------------------------ restores
CREATE TABLE english.sense_restores (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_version text NOT NULL,
  lemma          text NOT NULL,
  synset         text NOT NULL,
  reason         text NOT NULL CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 200),
  added_by       uuid NOT NULL REFERENCES public.accounts (id),
  added_at       timestamptz NOT NULL DEFAULT now(),
  retired_by     uuid REFERENCES public.accounts (id),
  retired_at     timestamptz,
  retire_reason  text CHECK (retire_reason IS NULL OR (retire_reason = btrim(retire_reason) AND char_length(retire_reason) BETWEEN 1 AND 200)),
  retired_by_block uuid REFERENCES english.blocklist (id),
  -- [A] traceability: the exact (version, lemma, synset) manifest row.
  CONSTRAINT sense_restores_manifest FOREIGN KEY (review_version, lemma, synset)
    REFERENCES english.review_manifest (version, lemma, synset),
  CONSTRAINT sense_restores_retire_fields CHECK (
    (retired_by IS NULL) = (retired_at IS NULL) AND (retired_at IS NULL) = (retire_reason IS NULL)
    AND (retired_by_block IS NULL OR retired_at IS NOT NULL))
);
CREATE UNIQUE INDEX sense_restores_one_active ON english.sense_restores (lemma, synset) WHERE retired_at IS NULL;

CREATE FUNCTION english.sense_restores_before_write() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid;
  disp text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sense restores are never deleted; retire them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  actor := english.content_writer();
  IF TG_OP = 'INSERT' THEN
    IF NEW.added_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'the restore must be made by the signed-in Super Admin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.retired_by IS NOT NULL OR NEW.retired_at IS NOT NULL OR NEW.retire_reason IS NOT NULL OR NEW.retired_by_block IS NOT NULL THEN
      RAISE EXCEPTION 'a restore starts active' USING ERRCODE = 'check_violation';
    END IF;
    SELECT m.pair_disposition INTO disp FROM english.review_manifest m
    WHERE m.version = NEW.review_version AND m.lemma = NEW.lemma AND m.synset = NEW.synset;
    IF disp IS NULL THEN
      RAISE EXCEPTION 'no such pair in that DG-SAFE review version' USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF disp <> 'RESTORE' THEN
      RAISE EXCEPTION 'the review disposition for this pair is %, not RESTORE', disp USING ERRCODE = 'check_violation';
    END IF;
    IF english.is_blocked(NEW.lemma, NEW.synset) THEN
      RAISE EXCEPTION 'this word or sense is blocked; a block always wins' USING ERRCODE = 'check_violation';
    END IF;
    NEW.added_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: only the one retirement (by a Super Admin, or automatically by a block they added).
  IF (NEW.id, NEW.review_version, NEW.lemma, NEW.synset, NEW.reason, NEW.added_by, NEW.added_at)
       IS DISTINCT FROM (OLD.id, OLD.review_version, OLD.lemma, OLD.synset, OLD.reason, OLD.added_by, OLD.added_at)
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

-- [C] A new block retires every active restore it covers, in the block's transaction (whole word: every
-- sense of the word; sense block: that pair), recorded as retired by the Super Admin who added the block.
CREATE FUNCTION english.blocklist_retire_restores() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT id FROM english.sense_restores
           WHERE lemma = NEW.lemma AND retired_at IS NULL AND (NEW.synset IS NULL OR synset = NEW.synset)
           ORDER BY id FOR UPDATE
  LOOP
    UPDATE english.sense_restores
    SET retired_by = NEW.added_by, retire_reason = 'Retired automatically: a block was added', retired_by_block = NEW.id
    WHERE id = r.id;
    PERFORM english.content_audit(NEW.added_by, 'ENGLISH_SENSE_RESTORE_RETIRED',
      jsonb_build_object('restore_id', r.id, 'cause', 'block_added', 'block_id', NEW.id));
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER blocklist_retire_restores AFTER INSERT ON english.blocklist
  FOR EACH ROW EXECUTE FUNCTION english.blocklist_retire_restores();

CREATE FUNCTION english.sense_restore_add(p_token text, p_review_version text, p_lemma text, p_synset text, p_reason text)
  RETURNS uuid LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
  new_id uuid;
BEGIN
  INSERT INTO english.sense_restores (review_version, lemma, synset, reason, added_by)
  VALUES (p_review_version, p_lemma, p_synset, p_reason, actor) RETURNING id INTO new_id;
  PERFORM english.content_audit(actor, 'ENGLISH_SENSE_RESTORED',
    jsonb_build_object('restore_id', new_id, 'lemma', p_lemma, 'synset', p_synset, 'review_version', p_review_version));
  PERFORM english.content_end_write();
  RETURN new_id;
END $$;

CREATE FUNCTION english.sense_restore_retire(p_token text, p_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
BEGIN
  UPDATE english.sense_restores SET retired_by = actor, retire_reason = p_reason WHERE id = p_id AND retired_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only an active restore can be retired' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM english.content_audit(actor, 'ENGLISH_SENSE_RESTORE_RETIRED', jsonb_build_object('restore_id', p_id, 'cause', 'super_admin'));
  PERFORM english.content_end_write();
END $$;

-- What the server may show: active restores whose exact word and sense are not blocked now (defence in
-- depth: [C] already retires covered restores when a block is added).
CREATE FUNCTION english.active_restores() RETURNS TABLE (lemma text, synset text) LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
  SELECT r.lemma, r.synset FROM english.sense_restores r
  WHERE r.retired_at IS NULL AND NOT english.is_blocked(r.lemma, r.synset) ORDER BY 1, 2
$$;

CREATE FUNCTION english.sense_restores_for_review(p_token text) RETURNS SETOF english.sense_restores
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  ok boolean;
BEGIN
  SELECT true INTO ok FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
  WHERE length(p_token) BETWEEN 32 AND 200 AND s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) AND s.revoked_at IS NULL
    AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
    AND s.credential_version = a.credential_version AND s.mfa_verified_at IS NOT NULL
    AND a.role = 'superadmin' AND a.status = 'active';
  IF ok IS NULL THEN
    RAISE EXCEPTION 'only the Super Admin can review sense restores' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT * FROM english.sense_restores ORDER BY lemma, synset, added_at;
END $$;

REVOKE ALL ON english.review_versions, english.review_manifest, english.sense_restores FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION english.review_frozen(), english.review_version_load(text, text, text, english.review_manifest_row[]),
  english.sense_restores_before_write(), english.blocklist_retire_restores(),
  english.sense_restore_add(text, text, text, text, text), english.sense_restore_retire(text, uuid, text),
  english.active_restores(), english.sense_restores_for_review(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT EXECUTE ON FUNCTION english.sense_restore_add(text, text, text, text, text), english.sense_restore_retire(text, uuid, text),
      english.active_restores(), english.sense_restores_for_review(text) TO aa_runtime;
  END IF;
END $$;
