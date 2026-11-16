-- Revert (v8, 14 Nov 2026) of migration 0039_rd1a_concept_diagrams.sql (and of the D1 limits,
-- migration 0040, if still present). Kept in db/rollback; used only with written approval, copied into
-- db/migrations under the next number above the highest applied migration (never a reserved lower number).
-- D3 (ACCEPTED PO decision): the rollback refuses, changing nothing, once any diagram, series,
-- publication or takedown row exists; after first use the recovery path is a reviewed forward fix.
-- [V8] + the takedown table, trigger and functions; header corrected (D3 was described as proposed).
-- [V7] + the guard trigger on book_chapters. [V5] + after_release, - may_author.
--
-- [V4] BA review of Rev 3 (9 Nov 2026, §5): compatibility with the project's own tooling.
-- The project never runs SQL by hand: a rollback is approved, copied into db/migrations under the
-- next number above the highest applied migration and applied by scripts/db-migrate.mjs, which runs each file with postgres.js
-- inside ITS OWN transaction (db/README.md "Rollbacks"). Rollback v3 could not run there at all:
-- its `\set` line is psql-only and postgres.js refuses BEGIN/COMMIT inside a file.
--
-- v4 is therefore ONE statement: a DO block that takes the ACCESS EXCLUSIVE locks, runs the refusal
-- guard and drops every object. A single statement is atomic under every client:
--  - the migration runner (the project's procedure): runs inside the runner's transaction; a refusal
--    aborts that transaction, nothing is recorded in schema_migrations, and `npm run db:migrate`
--    exits 1;
--  - psql (operator, only with written approval): `psql -X -1 -v ON_ERROR_STOP=1 -f <file>`
--    exits 0 = rolled back, 3 = refused (nothing changed). Plain `psql -f` also changes nothing on a
--    refusal, but exits 0, so the -v ON_ERROR_STOP=1 form is mandatory for an exit status;
--  - any other client, including one that splits a file into statements and carries on after
--    errors: a client that respects dollar quoting sees one statement (all or nothing); a naive
--    splitter that cuts at every ';' gets fragments, none of which is a runnable statement (the
--    DROPs are quoted strings run by EXECUTE inside the block), so it changes nothing.
-- The transaction, the exclusive locks (taken before the guard, so a concurrent insert either
-- commits first and refuses the rollback, or waits and then fails) and the guard are kept; they
-- now live inside the one statement instead of around separate statements.
DO $rd1a_rollback$
DECLARE
  stmt text;
BEGIN
  LOCK TABLE concept_diagram_series, chapter_concept_diagrams, concept_nodes, concept_links, concept_diagram_publications,
    concept_diagram_takedowns IN ACCESS EXCLUSIVE MODE;

  IF EXISTS (SELECT 1 FROM chapter_concept_diagrams) OR EXISTS (SELECT 1 FROM concept_diagram_publications)
     OR EXISTS (SELECT 1 FROM concept_diagram_series) OR EXISTS (SELECT 1 FROM concept_diagram_takedowns) THEN
    RAISE EXCEPTION 'concept diagrams exist (parent or teacher): rollback refused, nothing changed; use a forward fix'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Every DROP is a quoted string executed from this one statement: cut into pieces by a naive
  -- statement splitter, no piece of this block is a runnable statement on its own. [V4]
  FOREACH stmt IN ARRAY ARRAY[
    'DROP TRIGGER concept_diagram_takedowns_before_write ON concept_diagram_takedowns',  -- [V8]
    'DROP FUNCTION concept_diagram_takedowns_before_write()',  -- [V8]
    'DROP FUNCTION concept_diagram_oversight_actor(uuid)',  -- [V8]
    'DROP TABLE concept_diagram_takedowns',  -- [V8]
    'DROP TRIGGER book_chapters_keep_teacher_diagrams ON book_chapters',  -- [V7]
    'DROP FUNCTION book_chapters_keep_teacher_diagrams()',  -- [V7]
    'DROP FUNCTION concept_diagram_publish_to_students(uuid, uuid, uuid[])',
    'DROP TRIGGER concept_diagram_publications_superseded ON concept_diagram_publications',
    'DROP FUNCTION concept_diagram_publications_superseded()',
    'DROP TRIGGER concept_diagram_publications_before_write ON concept_diagram_publications',
    'DROP FUNCTION concept_diagram_publications_before_write()',
    'DROP TABLE concept_diagram_publications',
    'DROP FUNCTION concept_diagram_new_draft(uuid, uuid)',
    'DROP TRIGGER concept_links_before_write ON concept_links',
    'DROP TRIGGER concept_nodes_before_write ON concept_nodes',
    'DROP FUNCTION concept_parts_before_write()',
    'DROP TRIGGER chapter_concept_diagrams_after_release ON chapter_concept_diagrams',
    'DROP FUNCTION chapter_concept_diagrams_after_release()',
    'DROP TRIGGER chapter_concept_diagrams_before_write ON chapter_concept_diagrams',
    'DROP FUNCTION chapter_concept_diagrams_before_write()',
    'DROP FUNCTION concept_diagram_problem(uuid)',
    'DROP FUNCTION IF EXISTS concept_diagram_limits()',  -- separate D1 configuration, if it was applied
    'DROP FUNCTION concept_diagram_author_lock(uuid, text, uuid, uuid)',
    'DROP FUNCTION concept_diagram_teacher_scope(uuid, uuid)',
    'DROP TABLE concept_links',
    'DROP TABLE concept_nodes',
    'DROP TABLE chapter_concept_diagrams',
    'DROP TRIGGER concept_diagram_series_before_write ON concept_diagram_series',
    'DROP FUNCTION concept_diagram_series_before_write()',
    'DROP TABLE concept_diagram_series'
  ] LOOP
    EXECUTE stmt;
  END LOOP;
END $rd1a_rollback$;
