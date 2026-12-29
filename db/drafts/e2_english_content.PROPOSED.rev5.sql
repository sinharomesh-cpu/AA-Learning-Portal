-- PROPOSED, REVISION 5 (NOT APPROVED, NOT A MIGRATION): English Dictionary E-2, reviewed core entries
-- and block list. For BA/PO SQL review (29 Dec 2026). Supersedes Revision 4 (e44b4c393009c090), which stays on
-- record. Revision 5 changes ONLY the actor input (F-1, BA review 29 Dec 2026 §5): every function that acts
-- for a Super Admin takes the raw session token (text) instead of its SHA-256 (bytea) and hashes it here.
-- Everything else is Revision 4 unchanged.
-- record. Never run on TEST, shared or production databases: executed only on throwaway local
-- PostgreSQL 16, 17 and 18 databases, and in CI throwaway databases, by the proposal's test suite.
-- Migration number: NOT assigned (after the RD-1D Stage 1 number is settled).
-- Requirements: CR-11 rev 2 FR-034.2, FR-034.4, FR-037.1; DG-AC2, DG-AC3; BA reviews of 28 Dec 16:42, 17:28 and
-- 18:24 IST; PO decisions 28 Dec 18:25 IST: DG-5 (Super Admin only), E-8 (draft -> retired), DG-2 (guidance
-- bands), DB-ROLE (approved in principle: design and testing only).
--
-- Security model (Revision 4 changes in [R4]):
-- 1. PRIVILEGES ARE THE BOUNDARY. Nothing is granted to PUBLIC. `aa_runtime` gets USAGE on the schema,
--    SELECT on the child view and levels, and EXECUTE on 9 functions; no table privilege on content tables.
-- 2. [R4] TRUSTED SCHEMA. Every object lives in the dedicated schema `english`, owned by the migration
--    owner (a non-superuser on Neon). Nobody else has CREATE on it. CREATE on `public` is revoked from
--    PUBLIC (already the default on PostgreSQL 15+; kept explicitly for databases created earlier).
-- 3. [R4] Every function has `search_path = pg_catalog, english, pg_temp`: pg_catalog (system, trusted),
--    english (owner-only CREATE), pg_temp last (never searched for functions or operators). Every
--    reference is schema-qualified anyway (english.*, public.accounts, public.sessions,
--    public.audit_events), so name resolution does not depend on the path.
-- 4. Trusted actor (unchanged): resolved from the caller's session id hash in the database; live,
--    unrevoked, unexpired, current credential version, MFA-verified, active Super Admin; rows locked
--    FOR SHARE until commit.
-- 5. Row triggers (unchanged): content frozen by status; DELETE and TRUNCATE refused; lifecycle enforced
--    (draft -> approved -> retired, and draft -> retired per PO decision E-8).
-- 6. The writer marker `aa.english_writer` is DEFENCE IN DEPTH ONLY (a session can set it); under
--    `aa_runtime` it gives nothing, and the owner credential is for migrations only (DB-ROLE).

-- [R4] trusted schema
CREATE SCHEMA english;
REVOKE ALL ON SCHEMA english FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- ------------------------------------------------------------------ levels (BA item E-6)
-- Levels are the CONFIRMED FR-035 levels (Beginner, Intermediate, Advanced; OC-94(4): no school board).
-- Each carries a guidance grade range against the existing grade model (smallint 1..12, migration 0001).
-- The ranges are DG-2 decision values: PROPOSED below; changed only by a reviewed migration.
CREATE TABLE english.levels (
  level      text PRIMARY KEY CHECK (level IN ('beginner', 'intermediate', 'advanced')),
  position   smallint NOT NULL UNIQUE CHECK (position BETWEEN 1 AND 3),
  min_grade  smallint NOT NULL CHECK (min_grade BETWEEN 1 AND 12),
  max_grade  smallint NOT NULL CHECK (max_grade BETWEEN 1 AND 12),
  CONSTRAINT levels_range CHECK (min_grade <= max_grade)
);
INSERT INTO english.levels (level, position, min_grade, max_grade) VALUES
  ('beginner', 1, 1, 3), ('intermediate', 2, 4, 6), ('advanced', 3, 7, 12);   -- PROPOSED, DG-2

CREATE FUNCTION english.levels_frozen() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'English levels change only by a reviewed migration' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER levels_frozen BEFORE INSERT OR UPDATE OR DELETE ON english.levels
  FOR EACH ROW EXECUTE FUNCTION english.levels_frozen();
CREATE TRIGGER levels_no_truncate BEFORE TRUNCATE ON english.levels
  FOR EACH STATEMENT EXECUTE FUNCTION english.levels_frozen();

-- ------------------------------------------------------------------ core entries
CREATE TABLE english.core_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lemma           text NOT NULL CHECK (lemma ~ '^[a-z][a-z'' -]{0,39}$'),
  part_of_speech  text NOT NULL CHECK (part_of_speech IN ('noun', 'verb', 'adjective', 'adverb')),
  wordnet_synset  text CHECK (wordnet_synset IS NULL OR wordnet_synset ~ '^[0-9]{8}-[nvasr]$'),
  level           text NOT NULL REFERENCES english.levels (level),
  meaning         text NOT NULL CHECK (meaning = btrim(meaning) AND char_length(meaning) BETWEEN 1 AND 200),
  example         text CHECK (example IS NULL OR (example = btrim(example) AND char_length(example) BETWEEN 1 AND 200)),
  -- The approved entry this draft replaces; it is retired in the same transaction as this one is approved.
  replaces_id     uuid REFERENCES english.core_entries (id),
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'retired')),
  created_by      uuid NOT NULL REFERENCES public.accounts (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  approved_by     uuid REFERENCES public.accounts (id),
  approved_at     timestamptz,
  retired_by      uuid REFERENCES public.accounts (id),
  retired_at      timestamptz,
  retire_reason   text CHECK (retire_reason IS NULL OR (retire_reason = btrim(retire_reason) AND char_length(retire_reason) BETWEEN 1 AND 200)),
  -- The WordNet sense, when given, must be of the same word class (a and s are both adjectives).
  CONSTRAINT core_entries_synset_class CHECK (wordnet_synset IS NULL OR
    right(wordnet_synset, 1) = CASE part_of_speech WHEN 'noun' THEN 'n' WHEN 'verb' THEN 'v' WHEN 'adverb' THEN 'r'
                                                   ELSE right(wordnet_synset, 1) END
    AND (part_of_speech <> 'adjective' OR right(wordnet_synset, 1) IN ('a', 's'))),
  CONSTRAINT core_entries_not_self CHECK (replaces_id IS DISTINCT FROM id),
  -- Lifecycle fields by status. A retired entry may have been approved (then replaced or withdrawn) or may be
  -- a withdrawn draft (never approved).
  CONSTRAINT core_entries_status_fields CHECK (
    (approved_by IS NULL) = (approved_at IS NULL)
    AND (retired_by IS NULL) = (retired_at IS NULL)
    AND (retired_at IS NULL) = (retire_reason IS NULL)
    AND CASE status
          WHEN 'draft'    THEN approved_at IS NULL AND retired_at IS NULL
          WHEN 'approved' THEN approved_at IS NOT NULL AND retired_at IS NULL
          ELSE retired_at IS NOT NULL END)
);
-- One approved meaning per word, word class and level: the child sees one reviewed meaning first.
CREATE UNIQUE INDEX core_entries_one_approved
  ON english.core_entries (lemma, part_of_speech, level) WHERE status = 'approved';
-- A given approved entry is replaced by at most one live draft or approved entry.
CREATE UNIQUE INDEX core_entries_one_replacement
  ON english.core_entries (replaces_id) WHERE replaces_id IS NOT NULL AND status <> 'retired';
CREATE INDEX core_entries_lemma ON english.core_entries (lemma) WHERE status = 'approved';

-- ------------------------------------------------------------------ block list (BA items E-4, E-5)
-- Rows are never deleted: a block is lifted (who, when, why), keeping the history.
-- Whole-word block (synset NULL): at most one active per word. Sense block: at most one active per word and
-- sense. Any number of sense blocks can exist for one word, and they can coexist with a whole-word block.
CREATE TABLE english.blocklist (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lemma       text NOT NULL CHECK (lemma ~ '^[a-z][a-z'' -]{0,39}$'),
  synset      text CHECK (synset IS NULL OR synset ~ '^[0-9]{8}-[nvasr]$'),
  reason      text NOT NULL CHECK (reason IN ('sexual', 'profanity', 'slur', 'violence', 'self_harm', 'drugs', 'other')),
  added_by    uuid NOT NULL REFERENCES public.accounts (id),
  added_at    timestamptz NOT NULL DEFAULT now(),
  lifted_by   uuid REFERENCES public.accounts (id),
  lifted_at   timestamptz,
  lift_reason text CHECK (lift_reason IS NULL OR (lift_reason = btrim(lift_reason) AND char_length(lift_reason) BETWEEN 1 AND 200)),
  CONSTRAINT blocklist_lift_fields CHECK (
    (lifted_by IS NULL) = (lifted_at IS NULL) AND (lifted_at IS NULL) = (lift_reason IS NULL))
);
CREATE UNIQUE INDEX blocklist_one_word ON english.blocklist (lemma)
  WHERE synset IS NULL AND lifted_at IS NULL;
CREATE UNIQUE INDEX blocklist_one_sense ON english.blocklist (lemma, synset)
  WHERE synset IS NOT NULL AND lifted_at IS NULL;

-- Whether a word, or one sense of it, is blocked now. A whole-word block wins over everything (E-5):
-- with one in place the word is blocked whatever sense is asked about, and with p_synset NULL only a
-- whole-word block counts (the word itself is shown; its blocked senses are filtered one by one).
CREATE FUNCTION english.is_blocked(p_lemma text, p_synset text DEFAULT NULL) RETURNS boolean
  LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM english.blocklist b
                 WHERE b.lemma = p_lemma AND b.lifted_at IS NULL
                   AND (b.synset IS NULL OR (p_synset IS NOT NULL AND b.synset = p_synset)))
$$;

-- What a child may be shown: approved, and neither the word nor the entry's sense blocked. Read time is
-- where precedence is enforced, so a block added after approval hides the entry at once.
CREATE VIEW english.entries_for_children AS
  SELECT e.id, e.lemma, e.part_of_speech, e.wordnet_synset, e.level, e.meaning, e.example
  FROM english.core_entries e
  WHERE e.status = 'approved' AND NOT english.is_blocked(e.lemma, e.wordnet_synset);

-- ------------------------------------------------------------------ trusted actor and writer marker
-- The actor, from the session (E-1, E-10). Locks the session and account rows FOR SHARE until commit.
-- [R5 F-1] The argument is the RAW session token (the cookie value), hashed here exactly as hashToken()
-- does (SHA-256 of its UTF-8 bytes). The stored hash alone, which a reader of public.sessions could see,
-- never identifies an actor: a hash passed as text is hashed again and matches nothing.
CREATE FUNCTION english.content_actor(p_token text) RETURNS uuid LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid;
BEGIN
  IF p_token IS NULL OR length(p_token) NOT BETWEEN 32 AND 200 THEN
    RAISE EXCEPTION 'only the Super Admin can change English dictionary content' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.id INTO actor
  FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
  WHERE s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'))
    AND s.revoked_at IS NULL
    AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
    AND s.credential_version = a.credential_version
    AND s.mfa_verified_at IS NOT NULL
    AND a.role = 'superadmin' AND a.status = 'active'
  FOR SHARE OF s, a;
  IF actor IS NULL THEN
    RAISE EXCEPTION 'only the Super Admin can change English dictionary content' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Transaction-local marker: actor and this transaction's id. Cleared again by each function before it returns.
  PERFORM set_config('aa.english_writer', actor::text || ':' || txid_current()::text, true);
  RETURN actor;
END $$;

CREATE FUNCTION english.content_end_write() RETURNS void LANGUAGE sql
  SET search_path = pg_catalog, english, pg_temp AS $$
  SELECT set_config('aa.english_writer', '', true);
$$;

-- The actor the current change was authorised for, or an error when the change does not come from one of
-- the functions below in this transaction.
CREATE FUNCTION english.content_writer() RETURNS uuid LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  v text := current_setting('aa.english_writer', true);
BEGIN
  IF v IS NULL OR v = '' OR split_part(v, ':', 2) <> txid_current()::text THEN
    RAISE EXCEPTION 'English dictionary content changes only through its reviewed functions' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN split_part(v, ':', 1)::uuid;
END $$;

-- ------------------------------------------------------------------ row rules (E-2, E-3, E-8, E-9)
CREATE FUNCTION english.core_entries_before_write() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'English dictionary entries are never deleted; retire them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  actor := english.content_writer();
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.retired_by IS NOT NULL OR NEW.retired_at IS NOT NULL OR NEW.retire_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a core entry starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'the author must be the signed-in Super Admin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  -- UPDATE. What never changes, whatever the status.
  IF (NEW.id, NEW.lemma, NEW.created_by, NEW.created_at, NEW.replaces_id)
     IS DISTINCT FROM (OLD.id, OLD.lemma, OLD.created_by, OLD.created_at, OLD.replaces_id) THEN
    RAISE EXCEPTION 'an entry''s word, author and replacement link never change' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    -- Draft edit: content only.
    IF (NEW.approved_by, NEW.approved_at, NEW.retired_by, NEW.retired_at, NEW.retire_reason)
       IS DISTINCT FROM (OLD.approved_by, OLD.approved_at, OLD.retired_by, OLD.retired_at, OLD.retire_reason) THEN
      RAISE EXCEPTION 'a draft''s review fields are set only by approval or retirement' USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  -- Every status change keeps the content exactly as reviewed, including the WordNet sense (E-3).
  IF (NEW.part_of_speech, NEW.wordnet_synset, NEW.level, NEW.meaning, NEW.example)
     IS DISTINCT FROM (OLD.part_of_speech, OLD.wordnet_synset, OLD.level, OLD.meaning, OLD.example) THEN
    RAISE EXCEPTION 'reviewed content cannot change; retire the entry and approve a new draft' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'approved' THEN
    IF NEW.approved_by IS DISTINCT FROM actor OR NEW.retired_by IS NOT NULL OR NEW.retire_reason IS NOT NULL THEN
      RAISE EXCEPTION 'the approver must be the signed-in Super Admin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF english.is_blocked(NEW.lemma, NEW.wordnet_synset) THEN
      RAISE EXCEPTION 'this word or sense is blocked' USING ERRCODE = 'check_violation';
    END IF;
    NEW.approved_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF OLD.status IN ('draft', 'approved') AND NEW.status = 'retired' THEN
    -- Approval metadata stays exactly as it was (E-3).
    IF (NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at)
       OR NEW.retired_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'retirement keeps the approval record and is made by the signed-in Super Admin'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.retired_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  -- approved -> approved, approved -> draft, retired -> anything.
  RAISE EXCEPTION 'this entry cannot change from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER core_entries_before_write BEFORE INSERT OR UPDATE OR DELETE ON english.core_entries
  FOR EACH ROW EXECUTE FUNCTION english.core_entries_before_write();

CREATE FUNCTION english.blocklist_before_write() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'block list rows are never deleted; lift the block' USING ERRCODE = 'insufficient_privilege';
  END IF;
  actor := english.content_writer();
  IF TG_OP = 'INSERT' THEN
    IF NEW.added_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'the block must be added by the signed-in Super Admin' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.lifted_by IS NOT NULL OR NEW.lifted_at IS NOT NULL OR NEW.lift_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a block starts active' USING ERRCODE = 'check_violation';
    END IF;
    NEW.added_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: only the one lift.
  IF (NEW.id, NEW.lemma, NEW.synset, NEW.reason, NEW.added_by, NEW.added_at)
       IS DISTINCT FROM (OLD.id, OLD.lemma, OLD.synset, OLD.reason, OLD.added_by, OLD.added_at)
     OR OLD.lifted_at IS NOT NULL OR NEW.lifted_by IS DISTINCT FROM actor OR NEW.lift_reason IS NULL THEN
    RAISE EXCEPTION 'a block cannot change, except to be lifted once by the signed-in Super Admin'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.lifted_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER blocklist_before_write BEFORE INSERT OR UPDATE OR DELETE ON english.blocklist
  FOR EACH ROW EXECUTE FUNCTION english.blocklist_before_write();

CREATE FUNCTION english.content_no_truncate() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, english, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'English dictionary content is never truncated' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER core_entries_no_truncate BEFORE TRUNCATE ON english.core_entries
  FOR EACH STATEMENT EXECUTE FUNCTION english.content_no_truncate();
CREATE TRIGGER blocklist_no_truncate BEFORE TRUNCATE ON english.blocklist
  FOR EACH STATEMENT EXECUTE FUNCTION english.content_no_truncate();

-- ------------------------------------------------------------------ audit (E-7)
-- Written by each function in the same statement transaction as the change: if the audit row cannot be
-- written, the change is rolled back with it, and the reverse.
CREATE FUNCTION english.content_audit(p_actor uuid, p_event text, p_details jsonb) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, english, pg_temp AS $$
  INSERT INTO public.audit_events (event_type, outcome, actor_id, details) VALUES (p_event, 'success', p_actor, p_details);
$$;

-- ------------------------------------------------------------------ the only write paths
CREATE FUNCTION english.entry_create_draft(
  p_token text, p_lemma text, p_part_of_speech text, p_wordnet_synset text, p_level text,
  p_meaning text, p_example text, p_replaces uuid DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
  old english.core_entries;
  new_id uuid;
BEGIN
  IF p_replaces IS NOT NULL THEN
    SELECT * INTO old FROM english.core_entries WHERE id = p_replaces FOR UPDATE;
    IF old.id IS NULL OR old.status <> 'approved' THEN
      RAISE EXCEPTION 'only an approved entry can be replaced' USING ERRCODE = 'check_violation';
    END IF;
    IF (old.lemma, old.part_of_speech, old.level) IS DISTINCT FROM (p_lemma, p_part_of_speech, p_level) THEN
      RAISE EXCEPTION 'a replacement keeps the word, word class and level' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  INSERT INTO english.core_entries (lemma, part_of_speech, wordnet_synset, level, meaning, example, replaces_id, created_by)
  VALUES (p_lemma, p_part_of_speech, p_wordnet_synset, p_level, p_meaning, p_example, p_replaces, actor)
  RETURNING id INTO new_id;
  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_DRAFTED',
    jsonb_build_object('entry_id', new_id, 'lemma', p_lemma, 'replaces', p_replaces));
  PERFORM english.content_end_write();
  RETURN new_id;
END $$;

CREATE FUNCTION english.entry_update_draft(
  p_token text, p_id uuid, p_part_of_speech text, p_wordnet_synset text, p_level text,
  p_meaning text, p_example text) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
BEGIN
  UPDATE english.core_entries
  SET part_of_speech = p_part_of_speech, wordnet_synset = p_wordnet_synset, level = p_level,
      meaning = p_meaning, example = p_example
  WHERE id = p_id AND status = 'draft';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only a draft can be edited' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_EDITED', jsonb_build_object('entry_id', p_id));
  PERFORM english.content_end_write();
END $$;

-- Approve a draft. A replacement draft retires the entry it replaces first, in the same transaction, so
-- there is never a moment with two approved meanings or none.
CREATE FUNCTION english.entry_approve(p_token text, p_id uuid) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
  e english.core_entries;
BEGIN
  SELECT * INTO e FROM english.core_entries WHERE id = p_id FOR UPDATE;
  IF e.id IS NULL OR e.status <> 'draft' THEN
    RAISE EXCEPTION 'only a draft can be approved' USING ERRCODE = 'check_violation';
  END IF;
  IF e.replaces_id IS NOT NULL THEN
    UPDATE english.core_entries SET status = 'retired', retired_by = actor, retire_reason = 'replaced'
    WHERE id = e.replaces_id AND status = 'approved';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'the entry this draft replaces is no longer approved' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_RETIRED',
      jsonb_build_object('entry_id', e.replaces_id, 'reason', 'replaced', 'replaced_by', p_id));
  END IF;
  UPDATE english.core_entries SET status = 'approved', approved_by = actor WHERE id = p_id;
  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_APPROVED',
    jsonb_build_object('entry_id', p_id, 'lemma', e.lemma, 'replaces', e.replaces_id));
  PERFORM english.content_end_write();
END $$;

-- Retire an approved entry (withdrawn) or a draft (discarded).
CREATE FUNCTION english.entry_retire(p_token text, p_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
BEGIN
  UPDATE english.core_entries SET status = 'retired', retired_by = actor, retire_reason = p_reason
  WHERE id = p_id AND status IN ('draft', 'approved');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only a draft or an approved entry can be retired' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_RETIRED', jsonb_build_object('entry_id', p_id, 'reason', p_reason));
  PERFORM english.content_end_write();
END $$;

CREATE FUNCTION english.block_add(p_token text, p_lemma text, p_synset text, p_reason text) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
  new_id uuid;
BEGIN
  INSERT INTO english.blocklist (lemma, synset, reason, added_by) VALUES (p_lemma, p_synset, p_reason, actor)
  RETURNING id INTO new_id;
  -- The blocked word is not repeated in the audit row's details beyond the row id and the reason, so the
  -- audit log viewer never becomes a list of unsafe words.
  PERFORM english.content_audit(actor, 'ENGLISH_WORD_BLOCKED',
    jsonb_build_object('block_id', new_id, 'whole_word', p_synset IS NULL, 'reason', p_reason));
  PERFORM english.content_end_write();
  RETURN new_id;
END $$;

CREATE FUNCTION english.block_lift(p_token text, p_id uuid, p_reason text) RETURNS void LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  actor uuid := english.content_actor(p_token);
BEGIN
  UPDATE english.blocklist SET lifted_by = actor, lift_reason = p_reason WHERE id = p_id AND lifted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only an active block can be lifted' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM english.content_audit(actor, 'ENGLISH_BLOCK_LIFTED', jsonb_build_object('block_id', p_id));
  PERFORM english.content_end_write();
END $$;

-- ------------------------------------------------------------------ read paths for the runtime role (3B)
-- The reviewer screen (EG7): every entry, any status. Super Admin session only; reading is not audited.
CREATE FUNCTION english.entries_for_review(p_token text)
  RETURNS SETOF english.core_entries LANGUAGE plpgsql STABLE
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
DECLARE
  ok boolean;
BEGIN
  SELECT true INTO ok FROM public.sessions s JOIN public.accounts a ON a.id = s.account_id
  WHERE length(p_token) BETWEEN 32 AND 200 AND s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) AND s.revoked_at IS NULL
    AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
    AND s.credential_version = a.credential_version AND s.mfa_verified_at IS NOT NULL
    AND a.role = 'superadmin' AND a.status = 'active';
  IF ok IS NULL THEN
    RAISE EXCEPTION 'only the Super Admin can review English dictionary content' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT * FROM english.core_entries ORDER BY lemma, created_at;
END $$;

-- The active blocks, for the server's own filtering of the static WordNet data (E-1). Server-side only:
-- the application never sends this list to a browser.
CREATE FUNCTION english.active_blocks() RETURNS TABLE (lemma text, synset text) LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp AS $$
  SELECT b.lemma, b.synset FROM english.blocklist b WHERE b.lifted_at IS NULL ORDER BY 1, 2
$$;

-- ------------------------------------------------------------------ privileges (Rev 3: 3B; Rev 4: trusted schema)
REVOKE ALL ON english.levels, english.core_entries, english.blocklist, english.entries_for_children FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA english FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime') THEN
    GRANT USAGE ON SCHEMA english TO aa_runtime;
    GRANT SELECT ON english.entries_for_children, english.levels TO aa_runtime;
    GRANT EXECUTE ON FUNCTION
      english.is_blocked(text, text), english.active_blocks(), english.entries_for_review(text),
      english.entry_create_draft(text, text, text, text, text, text, text, uuid),
      english.entry_update_draft(text, uuid, text, text, text, text, text), english.entry_approve(text, uuid),
      english.entry_retire(text, uuid, text), english.block_add(text, text, text, text),
      english.block_lift(text, uuid, text)
    TO aa_runtime;
  END IF;
END $$;
