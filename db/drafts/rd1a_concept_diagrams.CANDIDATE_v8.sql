-- LOCAL CANDIDATE v8 (14 Nov 2026): RD-1 Concept Diagram, DUAL AUTHOR (Parent and Teacher) with
-- per-student publication history and controlled takedown. NOT A MIGRATION: no number, not in
-- db/migrations, applied only to throw-away local databases by tests. The exact text and checksum
-- need Product Owner approval before it is numbered.
--
-- Product Owner decisions this file implements (all ACCEPTED; recorded in the RD-1 Final
-- Implementation Brief, 13 Nov 2026, and the PO direction of 14 Nov 2026):
--  D1  Size limits of 40 concepts and 40 links, as configuration that can change without touching
--      this file: rd1a_concept_diagram_limits.CANDIDATE.sql. Option A: without that configuration
--      published diagrams stay readable, and creating, editing and publishing are refused.
--  D2  Version numbers are never reused, even after a draft is discarded ([V7]).
--  D3  The rollback refuses, changing nothing, once any diagram, series, publication or takedown
--      row exists: rd1a_concept_diagrams_rollback.CANDIDATE_v8.sql.
--  M3  One shared teacher series per chapter with per-student publication rows; publishing to one
--      student never supersedes another student's publication.
--  A draft whose author loses authorisation is KEPT and hidden; it resumes only when the author is
--      authorised again ([V3]).
--  No uncontrolled cascade: a chapter cannot be deleted while a teacher has diagrams for it ([V7]).
--  Takedown ([V8]): an authorised Admin or the Super Admin can take a released version out of
--      readers' view, with a reason, and restore it, with a reason. Nothing is deleted; every
--      takedown and restoration is kept as a row.
--
-- Changes by revision (history; the text below is the current rule):
--  [V8] 14 Nov 2026: + concept_diagram_takedowns and its trigger; a version under takedown cannot
--       be published to further students; header and comments corrected (D1 and D3 were described
--       as open or proposed; they are accepted). concept_diagram_problem's message for missing
--       limits no longer says "pending PO decision".
--  [V7] 13 Nov 2026: D2 (series.last_version); chapter-delete guard for teacher diagrams.
--  [V2]-[V6] 9-10 Nov 2026: BA review corrections, kept below as review history.
--
-- [V6] Correction for the BA review of v5 (10 Nov 2026): concept_diagram_new_draft() chose the
--     version to copy BEFORE taking the series lock, so a release committing in between was missed
--     (the new draft copied v1 although v2 had just been released). It now (1) checks and locks the
--     author's authorisation, (2) creates and locks the series row, and only then (3) reads the
--     series pointer and copies exactly that released version. The version number (INSERT trigger,
--     same series lock, same transaction) and the copied content come from one consistent series
--     state. Authorisation rules, lock order (authorising rows, then series row) and every other
--     object are unchanged.
--
-- [V5] Corrections for the BA review of v4 (10 Nov 2026):
--  V4-1 authorisation races on DRAFT writes: every draft write (creation and copying, concepts and
--     links inserted, changed or deleted, source note, discard) now uses the LOCKING check,
--     concept_diagram_author_lock(), like release and publication. The non-locking
--     concept_diagram_may_author() is removed, so no write path can check without locking. An
--     unlink, deactivation, approval change, ownership change or archive either commits first (the
--     write waits, re-checks and is refused) or waits until the write has committed. Scope rules
--     unchanged.
--  V4-2 series pointer: latest_released moves ONLY in an AFTER trigger of a genuine draft-to-
--     published transition. The series trigger accepts an UPDATE only to the series' highest
--     RELEASED version and only upward, so a direct UPDATE can never point to a draft, a
--     discarded or a nonexistent version; a direct INSERT must be authorised and start at 0; a
--     direct DELETE is refused while the chapter exists. The series lock is still taken BEFORE the
--     release's checks (FOR UPDATE in the BEFORE trigger), so the v4 version/publication
--     protection is unchanged.
--
-- [V4] Corrections for the BA review of Rev 3:
--  P1 publication-version concurrency: one lock per author series, a row in
--     concept_diagram_series. Every new version, every release and every publication takes that
--     row's lock BEFORE its latest-version check (new version and release: FOR UPDATE and an
--     UPDATE of latest_released; publication: FOR SHARE). A publication of an older version can
--     therefore never commit after a newer version's release has committed: under READ COMMITTED
--     it waits, re-reads latest_released and is refused; under REPEATABLE READ or SERIALIZABLE it
--     fails with a serialization error. (Replaces the v3 advisory lock, which a direct INSERT and a
--     direct release did not take.)
--  P1 authorisation concurrency: a teacher publication (and a release by any author) locks, FOR
--     SHARE, every row that grants that authorisation (chapter, book, book_children, student
--     account, teacher-student link, teacher account, teacher profile) while checking it. An
--     unlink, deactivation, approval change, unassignment, archive or unpublish either commits
--     first (the check, re-run on the new row versions, refuses) or waits until the publication
--     has committed. History already published is never touched.
--  P1 parent archived content: the authorisation check's parent branch now requires the book
--     AND the chapter not to be archived, as the application's ownedChapter() does.
--  D1 limits: in a separate configuration file (see the header); fail-closed without it.
--
-- [V3] Corrections for the BA review of Rev 2:
--  P1 publication integrity: a publication can be written only for the series' LATEST released
--     version, checked in the publications trigger (the database boundary), not only in the
--     publish function. A direct INSERT of an older version is refused.
--  P1 loss of scope: a draft's concepts, links and source note can change, and a draft can be
--     thrown away, only while its author may still author the chapter (parent: still the active
--     owner; teacher: still in scope). Otherwise the draft and all history are kept unchanged.
--  P1 account deletion: author_id and published_by are NOT NULL where they identify a series or a
--     publisher, and reference accounts with NO ACTION (no SET NULL), so a series key can never
--     become NULL, publication rows can never lose their (diagram, chapter, author) parent, and the
--     one-current-per-student index can never be bypassed by NULLs. Deleting a teacher's account
--     is refused while they have diagrams; deleting a parent's account removes their books, and
--     with them (by cascade) the books' chapters, diagrams and publications, as for every other
--     chapter page today.
--
-- RD-1A DRAFT (local, NOT a migration). No number is assigned and this file is outside
-- db/migrations, so no migration run, gate or checksum sees it. For the owner's SQL review only;
-- never applied to a shared database without a separate approval. Tested on throw-away
-- databases by tests/db/rd1aConceptDiagrams.test.ts.
--
-- Concept Diagram (§11, owner direction 31 Oct 2026: parent-authored v1). A parent who owns a book
-- writes a structured diagram for one of its chapters, reviews it and publishes it. Board, grade
-- and subject are NOT stored again: they come from the chapter's book (books.subject) and the
-- children it is assigned to (book_children -> student_profiles.grade), as everywhere else.
-- No AI: every diagram row says how it was made ('manual'); any future generator would need a new
-- value, a separate approval, and could only ever produce a draft that a person publishes.
--
-- [DUAL AUTHOR] Ownership: a diagram belongs to its author. Each author (the parent who owns the
-- book, or a teacher in scope for the chapter) has an independent series per chapter, so a parent's
-- and a teacher's diagrams for the same chapter coexist; one draft per series at a time.
-- PARENT series (unchanged behaviour): one published version per chapter series; publishing a
-- draft supersedes the parent's previous version; readers are the book's readers, as before.
-- [V2] TEACHER series: shared content. Each released version ('published') is an immutable content
-- snapshot that is never superseded as content. What a student sees is recorded per student in
-- concept_diagram_publications: publishing version N to selected, currently authorised students
-- makes it current FOR THOSE STUDENTS ONLY and supersedes only THOSE students' previous
-- publication. A student no longer authorised keeps their last publication.
-- Concepts and links can be written only while their diagram is a draft; a published or
-- superseded version never changes.
--
-- Reading (who may see a published diagram) is enforced by the application with the existing
-- book and chapter checks (getBookForViewer), exactly as for the chapter's pages.

CREATE TABLE chapter_concept_diagrams (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id    uuid NOT NULL REFERENCES book_chapters (id) ON DELETE CASCADE,
  version       int NOT NULL CHECK (version >= 1),
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'superseded')),
  -- How it was made. Only 'manual' (written by a person) exists in v1.
  made_by       text NOT NULL DEFAULT 'manual' CHECK (made_by IN ('manual')),
  -- The person who wrote it (the book's owner, or a teacher in scope), and who published it (the
  -- same person: [DUAL AUTHOR] each author publishes only their own).
  -- [V3] NOT NULL, NO ACTION (was nullable, ON DELETE SET NULL): (chapter_id, author_id) is the
  -- stable series key, so it can never become NULL. Accounts are deactivated, not deleted (no
  -- application path deletes an account); a direct delete of an author's account is refused while
  -- their diagrams exist, unless the same transaction removes them (a parent's books cascade).
  -- DEFERRABLE INITIALLY DEFERRED so the check runs after every cascade (the order in which
  -- PostgreSQL fires same-row foreign-key actions is not something to rely on).
  author_id     uuid NOT NULL REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,
  -- [DUAL AUTHOR] The author's role when the diagram was written, set by the database from the
  -- account (never from the application), so the source stays shown after the author's account
  -- changes or is removed.
  author_role   text NOT NULL CHECK (author_role IN ('parent', 'teacher')),
  published_by  uuid REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,  -- [V3] NO ACTION (was ON DELETE SET NULL)
  -- Where in the chapter the diagram comes from, as the parent states it (e.g. "Pages 2-7").
  source_note   text CHECK (source_note IS NULL OR char_length(source_note) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  superseded_at timestamptz,
  -- [DUAL AUTHOR] versions count per author series (was UNIQUE (chapter_id, version)).
  UNIQUE (chapter_id, author_id, version),
  CONSTRAINT chapter_concept_diagrams_status_fields CHECK (
    (status = 'draft' AND published_at IS NULL AND superseded_at IS NULL)
    OR (status = 'published' AND published_at IS NOT NULL AND superseded_at IS NULL)
    OR (status = 'superseded' AND published_at IS NOT NULL AND superseded_at IS NOT NULL)),
  -- [V3] every released or superseded version names its publisher (its author)
  CONSTRAINT chapter_concept_diagrams_publisher CHECK (status = 'draft' OR published_by IS NOT NULL)
);
-- [DUAL AUTHOR] one draft per author series (was per chapter). [V2] one published version only for
-- PARENT series; a teacher series keeps every released version (shared content), and a teacher
-- version is never 'superseded' as content (per-student history is in concept_diagram_publications).
CREATE UNIQUE INDEX chapter_concept_diagrams_one_draft ON chapter_concept_diagrams (chapter_id, author_id) WHERE status = 'draft';
CREATE UNIQUE INDEX chapter_concept_diagrams_one_published ON chapter_concept_diagrams (chapter_id, author_id)
  WHERE status = 'published' AND author_role = 'parent';
ALTER TABLE chapter_concept_diagrams
  ADD CONSTRAINT chapter_concept_diagrams_teacher_never_superseded CHECK (author_role = 'parent' OR status <> 'superseded'),
  -- [V2] the target of the publications' composite foreign key (the version belongs to that chapter and author)
  ADD CONSTRAINT chapter_concept_diagrams_id_chapter_author UNIQUE (id, chapter_id, author_id);

-- [V4] One row per author series (chapter, author): the single lock every new version, release and
-- publication of that series takes, and the series' latest released version. Created with the
-- series' first draft; only latest_released changes, only upward; removed only with its chapter.
CREATE TABLE concept_diagram_series (
  chapter_id      uuid NOT NULL REFERENCES book_chapters (id) ON DELETE CASCADE,
  author_id       uuid NOT NULL REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,
  latest_released int NOT NULL DEFAULT 0 CHECK (latest_released >= 0),
  -- [V7] D2: the highest version number ever given out in this series (never decreases, so a
  -- discarded draft's number is never reused).
  last_version    int NOT NULL DEFAULT 0,
  PRIMARY KEY (chapter_id, author_id),
  CONSTRAINT concept_diagram_series_versions CHECK (last_version >= latest_released)
);
-- Every version belongs to its series row (created by the version's insert trigger, below).
ALTER TABLE chapter_concept_diagrams
  ADD CONSTRAINT chapter_concept_diagrams_series FOREIGN KEY (chapter_id, author_id)
    REFERENCES concept_diagram_series (chapter_id, author_id) ON DELETE CASCADE;

CREATE FUNCTION concept_diagram_series_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  arole text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM book_chapters WHERE id = OLD.chapter_id) THEN
      RAISE EXCEPTION 'an author series is kept while its chapter exists' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- [V5] Only for an author who may author the chapter now (rows locked), and only empty.
    SELECT role INTO arole FROM accounts WHERE id = NEW.author_id;
    IF NEW.latest_released <> 0 OR NEW.last_version <> 0 OR arole IS NULL
       OR NOT concept_diagram_author_lock(NEW.author_id, arole, NEW.chapter_id) THEN
      RAISE EXCEPTION 'an author series starts empty, for an author of this chapter' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- [V5] UPDATE: only to the series' highest RELEASED version (published or superseded), only
  -- upward. The release's AFTER trigger is the only writer that can satisfy this: when it runs,
  -- the new version is already 'published'. A draft, discarded or nonexistent version is refused.
  -- [V7] last_version only increases (a version number is given out); latest_released is unchanged
  -- by that, or moves as before.
  IF (NEW.chapter_id, NEW.author_id) IS DISTINCT FROM (OLD.chapter_id, OLD.author_id)
     OR NEW.last_version < OLD.last_version THEN
    RAISE EXCEPTION 'an author series only moves forward to its newest released version' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.latest_released = OLD.latest_released THEN
    RETURN NEW;
  END IF;
  IF NEW.latest_released <= OLD.latest_released
     OR NEW.latest_released IS DISTINCT FROM (
          SELECT max(version) FROM chapter_concept_diagrams
          WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id AND status IN ('published', 'superseded')) THEN
    RAISE EXCEPTION 'an author series only moves forward to its newest released version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER concept_diagram_series_before_write BEFORE INSERT OR UPDATE OR DELETE ON concept_diagram_series
  FOR EACH ROW EXECUTE FUNCTION concept_diagram_series_before_write();

-- [DUAL AUTHOR] The students a teacher may author a chapter's diagram for now (the application's
-- teacherChapterScope, in SQL): active approved teacher, ACTIVE link whose subjects include the
-- book's subject, book given to that student, published and not archived, chapter not archived
-- and complete.
CREATE FUNCTION concept_diagram_teacher_scope(p_teacher uuid, p_chapter uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$
  SELECT k.student_id
  FROM book_chapters c
  JOIN books b ON b.id = c.book_id AND b.status = 'published' AND b.archived_at IS NULL
  JOIN book_children k ON k.book_id = b.id
  JOIN accounts s ON s.id = k.student_id AND s.role = 'student' AND s.status = 'active'
  JOIN teacher_student_links l ON l.student_id = k.student_id AND l.teacher_id = p_teacher
    AND l.status = 'active' AND b.subject = ANY (l.subjects)
  JOIN accounts a ON a.id = l.teacher_id AND a.role = 'teacher' AND a.status = 'active'
  JOIN teacher_profiles t ON t.account_id = l.teacher_id AND t.approval_status = 'approved'
  WHERE c.id = p_chapter AND c.archived_at IS NULL AND c.complete
$$;

-- [V5] (removed: concept_diagram_may_author(), the non-locking check. Every write uses the locking
-- check below, so no path can check authorisation without locking the rows that grant it.)

-- [V4] Whether this author may author this chapter's diagram NOW, with every row that grants it
-- locked FOR SHARE until the transaction ends (p_student narrows a teacher's check to one student).
-- parent: the active parent who owns the book, book and chapter not archived (as ownedChapter());
-- teacher: in scope (as teacherChapterScope / concept_diagram_teacher_scope).
-- [V5] Used by EVERY write: draft creation and copying, concepts, links, source note, discard,
-- series creation, release and every teacher publication. A concurrent unlink, deactivation,
-- approval change, unassignment, archive or unpublish updates or deletes one of these rows, so it
-- either committed before this check (READ COMMITTED re-evaluates the locked rows and refuses;
-- REPEATABLE READ / SERIALIZABLE raise a serialization error) or waits until this transaction ends.
CREATE FUNCTION concept_diagram_author_lock(p_author uuid, p_role text, p_chapter uuid, p_student uuid DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  IF p_role = 'parent' THEN
    PERFORM 1 FROM book_chapters c JOIN books b ON b.id = c.book_id
      JOIN accounts a ON a.id = b.owner_id AND a.role = 'parent' AND a.status = 'active'
      WHERE c.id = p_chapter AND b.owner_id = p_author AND c.archived_at IS NULL AND b.archived_at IS NULL
      FOR SHARE OF c, b, a;
    RETURN FOUND;
  ELSIF p_role = 'teacher' THEN
    PERFORM 1
      FROM book_chapters c
      JOIN books b ON b.id = c.book_id AND b.status = 'published' AND b.archived_at IS NULL
      JOIN book_children k ON k.book_id = b.id
      JOIN accounts s ON s.id = k.student_id AND s.role = 'student' AND s.status = 'active'
      JOIN teacher_student_links l ON l.student_id = k.student_id AND l.teacher_id = p_author
        AND l.status = 'active' AND b.subject = ANY (l.subjects)
      JOIN accounts a ON a.id = l.teacher_id AND a.role = 'teacher' AND a.status = 'active'
      JOIN teacher_profiles t ON t.account_id = l.teacher_id AND t.approval_status = 'approved'
      WHERE c.id = p_chapter AND c.archived_at IS NULL AND c.complete
        AND (p_student IS NULL OR k.student_id = p_student)
      FOR SHARE OF c, b, k, s, l, a, t;
    RETURN FOUND;
  END IF;
  RETURN false;
END $$;

CREATE TABLE concept_nodes (
  diagram_id   uuid NOT NULL REFERENCES chapter_concept_diagrams (id) ON DELETE CASCADE,
  -- Stable within its diagram (the renderer's node id).
  node_key     text NOT NULL CHECK (node_key ~ '^[a-z0-9-]{1,24}$'),
  -- NULL for the one central topic.
  parent_key   text,
  position     smallint NOT NULL CHECK (position BETWEEN 0 AND 99),
  title        text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  explanation  text NOT NULL CHECK (char_length(btrim(explanation)) BETWEEN 1 AND 400),
  example      text CHECK (example IS NULL OR char_length(btrim(example)) BETWEEN 1 AND 300),
  -- Where in the chapter, as the parent states it (e.g. "Book page 12").
  source       text CHECK (source IS NULL OR char_length(btrim(source)) BETWEEN 1 AND 120),
  -- Optional label on the line from the parent concept (e.g. "is made of").
  link_label   text CHECK (link_label IS NULL OR char_length(btrim(link_label)) BETWEEN 1 AND 40),
  PRIMARY KEY (diagram_id, node_key),
  FOREIGN KEY (diagram_id, parent_key) REFERENCES concept_nodes (diagram_id, node_key)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CHECK (parent_key IS NULL OR parent_key <> node_key)
);
CREATE UNIQUE INDEX concept_nodes_one_centre ON concept_nodes (diagram_id) WHERE parent_key IS NULL;

CREATE TABLE concept_links (
  diagram_id  uuid NOT NULL REFERENCES chapter_concept_diagrams (id) ON DELETE CASCADE,
  link_key    text NOT NULL CHECK (link_key ~ '^[a-z0-9-]{1,24}$'),
  from_key    text NOT NULL,
  to_key      text NOT NULL,
  -- Always labelled (CD-02: no unexplained connections).
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 40),
  PRIMARY KEY (diagram_id, link_key),
  FOREIGN KEY (diagram_id, from_key) REFERENCES concept_nodes (diagram_id, node_key) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (diagram_id, to_key) REFERENCES concept_nodes (diagram_id, node_key) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CHECK (from_key <> to_key),
  UNIQUE (diagram_id, from_key, to_key)
);

-- Size limits that keep a diagram readable on a phone (D1, accepted: 40 concepts, 40 links).
-- [V4] concept_diagram_limits() is NOT defined here: see rd1a_concept_diagram_limits.CANDIDATE.sql.
-- concept_diagram_problem refuses to publish while it is missing (fail-closed, D1 Option A).

-- ---------------------------------------------------------------- diagrams
CREATE FUNCTION chapter_concept_diagrams_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  arole text;
  problem text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- A draft may be thrown away; published and superseded versions go only with their chapter.
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM book_chapters WHERE id = OLD.chapter_id) THEN
      RAISE EXCEPTION 'a published concept diagram is kept as history' USING ERRCODE = 'check_violation';
    END IF;
    -- [V3] A draft is thrown away only while its author may still author the chapter; otherwise it
    -- is kept and hidden, and resumes if the author is authorised again (accepted PO decision).
    -- Removing the chapter still removes it.
    IF OLD.status = 'draft' AND EXISTS (SELECT 1 FROM book_chapters WHERE id = OLD.chapter_id)
       AND NOT concept_diagram_author_lock(OLD.author_id, OLD.author_role, OLD.chapter_id) THEN  -- [V5] locking
      RAISE EXCEPTION 'the author can no longer change this concept diagram; the draft is kept'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- [DUAL AUTHOR] The book's owner (the parent), or a teacher in scope for this chapter.
    -- [V5] the same LOCKING rule as every later write (concept_diagram_author_lock).
    SELECT role INTO arole FROM accounts WHERE id = NEW.author_id;
    IF arole = 'parent' AND concept_diagram_author_lock(NEW.author_id, 'parent', NEW.chapter_id) THEN
      NEW.author_role := 'parent';
    ELSIF arole = 'teacher' AND concept_diagram_author_lock(NEW.author_id, 'teacher', NEW.chapter_id) THEN
      NEW.author_role := 'teacher';
    ELSE
      RAISE EXCEPTION 'only the book''s owner or a teacher in scope can write a concept diagram for this chapter' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a concept diagram starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    -- The next version number in this author's series, from the database. [DUAL AUTHOR]
    -- [V4] under the series lock (row created with the series' first draft).
    INSERT INTO concept_diagram_series (chapter_id, author_id) VALUES (NEW.chapter_id, NEW.author_id)
      ON CONFLICT DO NOTHING;
    PERFORM 1 FROM concept_diagram_series WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id FOR UPDATE;
    -- [V7] D2: the next number ever given out in this series, never a discarded draft's number.
    UPDATE concept_diagram_series SET last_version = last_version + 1
    WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id
    RETURNING last_version INTO NEW.version;
    NEW.created_at := now();
    NEW.published_by := NULL;
    RETURN NEW;
  END IF;

  -- UPDATE
  -- [V3] author_id never changes (no "cleared by a deleted account" case any more).
  IF (NEW.id, NEW.chapter_id, NEW.version, NEW.made_by, NEW.created_at, NEW.author_role, NEW.author_id)
     IS DISTINCT FROM (OLD.id, OLD.chapter_id, OLD.version, OLD.made_by, OLD.created_at, OLD.author_role, OLD.author_id) THEN
    RAISE EXCEPTION 'a concept diagram''s chapter, version and author cannot change' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    IF NEW.published_by IS NOT NULL THEN
      RAISE EXCEPTION 'a draft has no publisher' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT concept_diagram_author_lock(NEW.author_id, NEW.author_role, NEW.chapter_id) THEN  -- [V5] locking
      RAISE EXCEPTION 'the author can no longer change this concept diagram; the draft is kept'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;  -- the source note may be edited while a draft
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'published' THEN
    -- [DUAL AUTHOR] Reviewed and published by its own author (a person; never automatic): the
    -- parent who still owns the book, or a teacher still in scope (deactivated, suspended or
    -- unlinked teachers can no longer publish; PO §2.5).
    IF NEW.published_by IS DISTINCT FROM NEW.author_id THEN
      RAISE EXCEPTION 'only its author can publish a concept diagram' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- [V4] The series lock first, then the author's authorisation with its rows locked.
    -- [V5] The lock is taken here (FOR UPDATE); latest_released moves in the AFTER trigger below,
    -- once this version really is 'published'. A publication of an older version waiting on the
    -- series lock then re-reads it and is refused (unchanged from v4).
    PERFORM 1 FROM concept_diagram_series WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id FOR UPDATE;
    IF NOT concept_diagram_author_lock(NEW.author_id, NEW.author_role, NEW.chapter_id) THEN
      RAISE EXCEPTION 'the author can no longer publish a concept diagram for this chapter' USING ERRCODE = 'insufficient_privilege';
    END IF;
    problem := concept_diagram_problem(NEW.id);
    IF problem IS NOT NULL THEN
      RAISE EXCEPTION 'the concept diagram cannot be published: %', problem USING ERRCODE = 'check_violation';
    END IF;
    NEW.published_at := now();
    -- PARENT: the parent's previous published version becomes history (unchanged behaviour).
    -- [V2] TEACHER: releasing a version supersedes nothing; who sees it is decided per student by
    -- concept_diagram_publish_to_students.
    IF NEW.author_role = 'parent' THEN
      UPDATE chapter_concept_diagrams SET status = 'superseded'
      WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id AND status = 'published' AND id <> NEW.id;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'published' AND NEW.status = 'superseded'
     AND (NEW.published_at, NEW.published_by, NEW.source_note) IS NOT DISTINCT FROM (OLD.published_at, OLD.published_by, OLD.source_note) THEN
    NEW.superseded_at := now();
    RETURN NEW;
  END IF;
  -- [V3] (removed: "the database clearing a deleted publisher account"; accounts are referenced NO ACTION)
  RAISE EXCEPTION 'a published concept diagram cannot change; edit a new draft instead' USING ERRCODE = 'check_violation';
END $$;

-- The same checks as the renderer (src/lib/conceptDiagram.ts checkDiagram): one central topic,
-- at least two concepts, every concept reaches the centre, text present, links labelled.
CREATE FUNCTION concept_diagram_problem(p_diagram uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  n int;
  reached int;
  lim record;
BEGIN
  -- [V4] D1 limits are separate configuration: refuse to publish without them (D1 Option A).
  IF to_regprocedure('concept_diagram_limits()') IS NULL THEN
    RETURN 'size limits are not configured (D1)';
  END IF;
  SELECT * INTO lim FROM concept_diagram_limits();
  SELECT count(*) INTO n FROM concept_nodes WHERE diagram_id = p_diagram;
  IF n < 2 THEN RETURN 'it needs a central topic and at least one concept'; END IF;
  IF n > lim.max_nodes THEN RETURN format('at most %s concepts', lim.max_nodes); END IF;
  IF (SELECT count(*) FROM concept_links WHERE diagram_id = p_diagram) > lim.max_links THEN
    RETURN format('at most %s links', lim.max_links);
  END IF;
  IF (SELECT count(*) FROM concept_nodes WHERE diagram_id = p_diagram AND parent_key IS NULL) <> 1 THEN
    RETURN 'it needs exactly one central topic';
  END IF;
  WITH RECURSIVE tree AS (
    SELECT node_key FROM concept_nodes WHERE diagram_id = p_diagram AND parent_key IS NULL
    UNION
    SELECT c.node_key FROM concept_nodes c JOIN tree t ON c.parent_key = t.node_key WHERE c.diagram_id = p_diagram
  )
  SELECT count(*) INTO reached FROM tree;
  IF reached <> n THEN RETURN 'every concept must connect to the central topic'; END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER chapter_concept_diagrams_before_write BEFORE INSERT OR UPDATE OR DELETE ON chapter_concept_diagrams
  FOR EACH ROW EXECUTE FUNCTION chapter_concept_diagrams_before_write();

-- [V5] The ONLY writer of concept_diagram_series.latest_released: after a version has genuinely
-- gone from draft to published (its row is 'published' when this runs, which the series trigger
-- requires). The series row is already locked by the BEFORE trigger of the same UPDATE.
CREATE FUNCTION chapter_concept_diagrams_after_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE concept_diagram_series SET latest_released = NEW.version
  WHERE chapter_id = NEW.chapter_id AND author_id = NEW.author_id;
  RETURN NULL;
END $$;
CREATE TRIGGER chapter_concept_diagrams_after_release AFTER UPDATE OF status ON chapter_concept_diagrams
  FOR EACH ROW WHEN (OLD.status = 'draft' AND NEW.status = 'published')
  EXECUTE FUNCTION chapter_concept_diagrams_after_release();

-- ---------------------------------------------------------------- concepts and links: drafts only
CREATE FUNCTION concept_parts_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.diagram_id ELSE NEW.diagram_id END;
  st text;
  dg chapter_concept_diagrams%ROWTYPE;
BEGIN
  SELECT * INTO dg FROM chapter_concept_diagrams WHERE id = d;
  st := dg.status;
  -- A diagram being deleted (draft thrown away, or its chapter removed) takes its parts with it.
  IF st IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF st <> 'draft' THEN
    RAISE EXCEPTION 'a published concept diagram cannot change; edit a new draft instead' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.diagram_id <> OLD.diagram_id THEN
    RAISE EXCEPTION 'a concept stays in its diagram' USING ERRCODE = 'check_violation';
  END IF;
  -- [V3] Only while the draft's author may still author the chapter (loss of scope keeps the draft
  -- exactly as it was).
  IF NOT concept_diagram_author_lock(dg.author_id, dg.author_role, dg.chapter_id) THEN  -- [V5] locking
    RAISE EXCEPTION 'the author can no longer change this concept diagram; the draft is kept'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER concept_nodes_before_write BEFORE INSERT OR UPDATE OR DELETE ON concept_nodes
  FOR EACH ROW EXECUTE FUNCTION concept_parts_before_write();
CREATE TRIGGER concept_links_before_write BEFORE INSERT OR UPDATE OR DELETE ON concept_links
  FOR EACH ROW EXECUTE FUNCTION concept_parts_before_write();

-- ---------------------------------------------------------------- [V2] per-student publications
-- Which released teacher version each student sees, and their history. One row per (version,
-- student); at most one CURRENT row (superseded_at IS NULL) per (chapter, author, student). Rows are
-- written only by concept_diagram_publish_to_students and never deleted while the version and the
-- student's account exist; a row is superseded only when a newer version of the same series is
-- published to THE SAME student in the same transaction (deferred check), so publishing to one
-- student can never supersede another student's publication.
CREATE TABLE concept_diagram_publications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  diagram_id    uuid NOT NULL,
  chapter_id    uuid NOT NULL,
  -- [V3] NOT NULL (was nullable): with a NULL author the composite foreign key below is not
  -- checked (MATCH SIMPLE) and the one-current index treats every NULL as distinct.
  author_id     uuid NOT NULL,
  -- A student's own history goes with the student's account (privacy deletion).
  student_id    uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  version       int NOT NULL,
  published_by  uuid NOT NULL REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,  -- [V3] NOT NULL, NO ACTION (was SET NULL)
  published_at  timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  UNIQUE (diagram_id, student_id),
  -- [V3] no ON UPDATE CASCADE: none of the three columns can change any more.
  FOREIGN KEY (diagram_id, chapter_id, author_id) REFERENCES chapter_concept_diagrams (id, chapter_id, author_id)
    ON DELETE CASCADE,
  CHECK (superseded_at IS NULL OR superseded_at >= published_at)
);
CREATE UNIQUE INDEX concept_diagram_publications_one_current
  ON concept_diagram_publications (chapter_id, author_id, student_id) WHERE superseded_at IS NULL;
CREATE INDEX concept_diagram_publications_student_current
  ON concept_diagram_publications (student_id, chapter_id) WHERE superseded_at IS NULL;

CREATE FUNCTION concept_diagram_publications_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d chapter_concept_diagrams%ROWTYPE;
  lr int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- History goes only with its version (its chapter removed) or the student's account.
    IF EXISTS (SELECT 1 FROM chapter_concept_diagrams WHERE id = OLD.diagram_id)
       AND EXISTS (SELECT 1 FROM accounts WHERE id = OLD.student_id) THEN
      RAISE EXCEPTION 'a concept diagram publication is kept as history' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO d FROM chapter_concept_diagrams WHERE id = NEW.diagram_id;
    -- Only a released TEACHER version, published by its own author, to a student that author is
    -- authorised for NOW (new publications go only to currently authorised students).
    IF d.id IS NULL OR d.author_role <> 'teacher' OR d.status <> 'published' THEN
      RAISE EXCEPTION 'only a released teacher version can be published to a student' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.published_by IS DISTINCT FROM d.author_id THEN
      RAISE EXCEPTION 'a teacher publishes only their own version, only to a student they are authorised for now'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- [V8] A version under takedown is not published to anyone else. The version row is locked
    -- (shared) first; a takedown locks the same row exclusively, so the two are serialised.
    PERFORM 1 FROM chapter_concept_diagrams WHERE id = NEW.diagram_id FOR SHARE;
    IF EXISTS (SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = NEW.diagram_id AND restored_at IS NULL) THEN
      RAISE EXCEPTION 'this version has been taken down and cannot be published' USING ERRCODE = 'check_violation';
    END IF;
    -- [V4] The series lock (shared: publications of the same version do not wait for each other; a
    -- release waits for them, and they wait for a release), THEN the latest-version rule on the
    -- series row as it is after any release that committed first.
    SELECT latest_released INTO lr FROM concept_diagram_series
    WHERE chapter_id = d.chapter_id AND author_id = d.author_id FOR SHARE;
    IF lr IS DISTINCT FROM d.version THEN
      RAISE EXCEPTION 'only the latest released version can be published' USING ERRCODE = 'check_violation';
    END IF;
    -- [V4] The student must be authorised NOW, with every row that grants it locked until commit.
    IF NOT concept_diagram_author_lock(d.author_id, 'teacher', d.chapter_id, NEW.student_id) THEN
      RAISE EXCEPTION 'a teacher publishes only their own version, only to a student they are authorised for now'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.chapter_id := d.chapter_id;
    NEW.author_id := d.author_id;
    NEW.version := d.version;
    NEW.published_at := now();
    NEW.superseded_at := NULL;
    RETURN NEW;
  END IF;
  -- UPDATE: only superseding once (checked at commit by concept_diagram_publications_superseded).
  -- [V3] (removed: clearing a removed teacher's or publisher's account; NO ACTION references)
  IF (NEW.id, NEW.diagram_id, NEW.chapter_id, NEW.author_id, NEW.student_id, NEW.version, NEW.published_at, NEW.published_by)
       IS DISTINCT FROM (OLD.id, OLD.diagram_id, OLD.chapter_id, OLD.author_id, OLD.student_id, OLD.version, OLD.published_at, OLD.published_by) THEN
    RAISE EXCEPTION 'a concept diagram publication cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    IF OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL THEN
      RAISE EXCEPTION 'a concept diagram publication cannot change' USING ERRCODE = 'check_violation';
    END IF;
    NEW.superseded_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER concept_diagram_publications_before_write BEFORE INSERT OR UPDATE OR DELETE ON concept_diagram_publications
  FOR EACH ROW EXECUTE FUNCTION concept_diagram_publications_before_write();

-- At commit: a superseded publication must have been replaced, for THE SAME student and series, by
-- a current publication of a later version. So nothing can supersede a student's publication
-- except publishing a newer version to that same student; cross-student supersession is impossible.
CREATE FUNCTION concept_diagram_publications_superseded() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.superseded_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM concept_diagram_publications p
       WHERE p.chapter_id = NEW.chapter_id AND p.author_id = NEW.author_id  -- [V3] never NULL
         AND p.student_id = NEW.student_id AND p.superseded_at IS NULL AND p.version > NEW.version) THEN
    RAISE EXCEPTION 'a student''s publication is superseded only by a newer version published to that student'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER concept_diagram_publications_superseded AFTER UPDATE OF superseded_at ON concept_diagram_publications
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION concept_diagram_publications_superseded();

-- Publishing a teacher's version to students (the teacher's single Publish action). p_actor is the
-- application's authenticated user (the database cannot see who that is: application-enforced);
-- the database checks it is the version's author and that every chosen student is authorised now.
-- Releases the draft if needed, then for each student: already current -> nothing (no duplicate
-- history); otherwise supersede only that student's current publication and add the new one.
-- Only the series' LATEST released version can be published, so history only moves forward
-- ([V3] also enforced by the publications trigger for any direct write).
CREATE FUNCTION concept_diagram_publish_to_students(p_diagram uuid, p_actor uuid, p_students uuid[]) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  d chapter_concept_diagrams%ROWTYPE;
  s uuid;
  added int := 0;
BEGIN
  -- [V4] Lock order everywhere: the version's row, then its series row, then authorising rows.
  SELECT * INTO d FROM chapter_concept_diagrams WHERE id = p_diagram FOR UPDATE;
  IF d.id IS NULL OR d.author_role <> 'teacher' OR d.author_id IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'a teacher publishes only their own version' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(cardinality(p_students), 0) = 0 THEN
    RAISE EXCEPTION 'choose at least one student' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM concept_diagram_series WHERE chapter_id = d.chapter_id AND author_id = d.author_id FOR UPDATE;  -- [V4]
  IF d.status = 'draft' THEN
    UPDATE chapter_concept_diagrams SET status = 'published', published_by = p_actor WHERE id = p_diagram;  -- checks run in the trigger
  END IF;
  IF (SELECT latest_released FROM concept_diagram_series WHERE chapter_id = d.chapter_id AND author_id = d.author_id)
     IS DISTINCT FROM d.version THEN  -- [V4] read under the series lock
    RAISE EXCEPTION 'only the latest released version can be published' USING ERRCODE = 'check_violation';
  END IF;
  -- Every chosen student must be authorised NOW, even one who already has this version: a teacher
  -- who lost authorisation is refused outright, never silently "succeeds".
  IF EXISTS (SELECT 1 FROM unnest(p_students) AS x
             WHERE x IS NULL OR x NOT IN (SELECT concept_diagram_teacher_scope(d.author_id, d.chapter_id))) THEN
    RAISE EXCEPTION 'a teacher publishes only to students they are authorised for now' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH s IN ARRAY (SELECT array_agg(DISTINCT x) FROM unnest(p_students) AS x) LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM concept_diagram_publications
                          WHERE diagram_id = p_diagram AND student_id = s AND superseded_at IS NULL);
    UPDATE concept_diagram_publications SET superseded_at = now()
    WHERE chapter_id = d.chapter_id AND author_id = d.author_id AND student_id = s AND superseded_at IS NULL;
    INSERT INTO concept_diagram_publications (diagram_id, chapter_id, author_id, student_id, version, published_by)
    VALUES (p_diagram, d.chapter_id, d.author_id, s, d.version, p_actor);
    added := added + 1;
  END LOOP;
  RETURN added;
END $$;

-- Starting the next version from the published one: a new draft with the same concepts and
-- links, for the owner to edit (CD versioning). Returns the new draft's id.
-- [DUAL AUTHOR] From the author's OWN latest released version only; never another author's.
CREATE FUNCTION concept_diagram_new_draft(p_chapter uuid, p_author uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  src chapter_concept_diagrams%ROWTYPE;
  nd uuid;
  arole text;
  lr int;
BEGIN
  -- [V6] 1. The author's authorisation, with the rows that grant it locked (same rule and same
  -- refusal as the INSERT trigger, which checks again below).
  SELECT role INTO arole FROM accounts WHERE id = p_author;
  IF arole IS NULL OR arole NOT IN ('parent', 'teacher')
     OR NOT concept_diagram_author_lock(p_author, arole, p_chapter) THEN
    RAISE EXCEPTION 'only the book''s owner or a teacher in scope can write a concept diagram for this chapter' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- [V6] 2. The series lock (the series row is created with the author's first draft). A release in
  -- progress holds this lock, so we wait for it to commit or roll back.
  INSERT INTO concept_diagram_series (chapter_id, author_id) VALUES (p_chapter, p_author) ON CONFLICT DO NOTHING;
  SELECT latest_released INTO lr FROM concept_diagram_series
  WHERE chapter_id = p_chapter AND author_id = p_author FOR UPDATE;
  -- [V6] 3. Only now the source: exactly the series' latest released version, read after the lock
  -- (a new statement snapshot, so a release that committed while we waited is seen).
  IF lr > 0 THEN
    SELECT * INTO src FROM chapter_concept_diagrams
    WHERE chapter_id = p_chapter AND author_id = p_author AND version = lr AND status = 'published';
  END IF;
  INSERT INTO chapter_concept_diagrams (chapter_id, version, author_id, author_role, source_note)
  VALUES (p_chapter, 0, p_author, 'parent', src.source_note) RETURNING id INTO nd;  -- author_role is set by the trigger
  IF src.id IS NOT NULL THEN
    INSERT INTO concept_nodes (diagram_id, node_key, parent_key, position, title, explanation, example, source, link_label)
    SELECT nd, node_key, parent_key, position, title, explanation, example, source, link_label
    FROM concept_nodes WHERE diagram_id = src.id;
    INSERT INTO concept_links (diagram_id, link_key, from_key, to_key, label)
    SELECT nd, link_key, from_key, to_key, label FROM concept_links WHERE diagram_id = src.id;
  END IF;
  RETURN nd;
END $$;

-- ---------------------------------------------------------------- [V7] teacher work is never cascaded away
-- Deleting a chapter (directly, or through its book or the parent's account) is refused while a
-- teacher has diagrams for it. The application never deletes a complete chapter, a book or an
-- account; an erasure of that kind needs a reviewed, audited workflow first (open policy decision).
CREATE FUNCTION book_chapters_keep_teacher_diagrams() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = OLD.id AND author_role = 'teacher') THEN
    RAISE EXCEPTION 'this chapter has a teacher''s concept diagrams; it cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER book_chapters_keep_teacher_diagrams BEFORE DELETE ON book_chapters
  FOR EACH ROW EXECUTE FUNCTION book_chapters_keep_teacher_diagrams();

-- ---------------------------------------------------------------- [V8] controlled takedown
-- A released version (parent or teacher) can be taken out of readers' view and restored. One row
-- per takedown; the row is never deleted while its version exists, and can change only once, to
-- record the restoration. At most one takedown of a version is active at a time. The application
-- hides a version from every reader while it has an active takedown; the author still sees it,
-- marked as taken down. Who may do this is checked here as well as in the application: the active
-- Super Admin, or an active Admin holding the 'content_oversight' permission
-- (rd1_admin_content_oversight.CANDIDATE.sql; without that file only the Super Admin can).
CREATE TABLE concept_diagram_takedowns (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  diagram_id     uuid NOT NULL REFERENCES chapter_concept_diagrams (id) ON DELETE CASCADE,
  taken_down_by  uuid NOT NULL REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,
  reason         text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 500),
  taken_down_at  timestamptz NOT NULL DEFAULT now(),
  restored_by    uuid REFERENCES accounts (id) DEFERRABLE INITIALLY DEFERRED,
  restore_reason text CHECK (restore_reason IS NULL OR char_length(btrim(restore_reason)) BETWEEN 10 AND 500),
  restored_at    timestamptz,
  CONSTRAINT concept_diagram_takedowns_restore_complete
    CHECK ((restored_at IS NULL) = (restored_by IS NULL) AND (restored_at IS NULL) = (restore_reason IS NULL)),
  CONSTRAINT concept_diagram_takedowns_restore_after CHECK (restored_at IS NULL OR restored_at >= taken_down_at)
);
CREATE UNIQUE INDEX concept_diagram_takedowns_one_active ON concept_diagram_takedowns (diagram_id) WHERE restored_at IS NULL;
CREATE INDEX concept_diagram_takedowns_history ON concept_diagram_takedowns (diagram_id, taken_down_at);

CREATE FUNCTION concept_diagram_oversight_actor(p_actor uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM accounts a
    WHERE a.id = p_actor AND a.status = 'active'
      AND (a.role = 'superadmin'
           OR (a.role = 'admin' AND EXISTS (SELECT 1 FROM admin_permissions p
                                            WHERE p.account_id = a.id AND 'content_oversight' = ANY (p.permissions)))))
$$;

CREATE FUNCTION concept_diagram_takedowns_before_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Takedown history goes only with its version (its chapter removed).
    IF EXISTS (SELECT 1 FROM chapter_concept_diagrams WHERE id = OLD.diagram_id) THEN
      RAISE EXCEPTION 'a concept diagram takedown is kept as history' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The version row is locked exclusively: serialised with a publication of the same version.
    SELECT status INTO st FROM chapter_concept_diagrams WHERE id = NEW.diagram_id FOR UPDATE;
    IF st IS NULL OR st = 'draft' THEN
      RAISE EXCEPTION 'only a released concept diagram version can be taken down' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT concept_diagram_oversight_actor(NEW.taken_down_by) THEN
      RAISE EXCEPTION 'this account may not take a concept diagram down' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.restored_at IS NOT NULL OR NEW.restored_by IS NOT NULL OR NEW.restore_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a takedown starts active' USING ERRCODE = 'check_violation';
    END IF;
    NEW.taken_down_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: only the one restoration.
  IF (NEW.id, NEW.diagram_id, NEW.taken_down_by, NEW.reason, NEW.taken_down_at)
       IS DISTINCT FROM (OLD.id, OLD.diagram_id, OLD.taken_down_by, OLD.reason, OLD.taken_down_at)
     OR OLD.restored_at IS NOT NULL OR NEW.restored_at IS NULL THEN
    RAISE EXCEPTION 'a concept diagram takedown cannot change, except to be restored once' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT concept_diagram_oversight_actor(NEW.restored_by) THEN
    RAISE EXCEPTION 'this account may not restore a concept diagram' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.restored_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER concept_diagram_takedowns_before_write BEFORE INSERT OR UPDATE OR DELETE ON concept_diagram_takedowns
  FOR EACH ROW EXECUTE FUNCTION concept_diagram_takedowns_before_write();
