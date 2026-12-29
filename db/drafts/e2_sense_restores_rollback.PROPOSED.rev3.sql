-- PROPOSED ROLLBACK, REVISION 3 (NOT APPROVED, NOT A MIGRATION) for e2_sense_restores.PROPOSED.rev3.sql.
-- As Revision 2; only the function signatures follow the F-1 change.
-- Refuses, and changes nothing, once any restore row exists (active or retired): restore history is review
-- evidence. The pinned review manifest is removed only together with the restore table (nothing refers to it
-- then). Audit rows stay (append-only).
DO $$
BEGIN
  LOCK TABLE english.sense_restores IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM english.sense_restores) THEN
    RAISE EXCEPTION 'sense restores exist: rollback refused, nothing changed';
  END IF;
  DROP TRIGGER blocklist_retire_restores ON english.blocklist;
  DROP FUNCTION english.blocklist_retire_restores();
  DROP FUNCTION english.sense_restores_for_review(text);
  DROP FUNCTION english.active_restores();
  DROP FUNCTION english.sense_restore_retire(text, uuid, text);
  DROP FUNCTION english.sense_restore_add(text, text, text, text, text);
  DROP TABLE english.sense_restores;
  DROP FUNCTION english.sense_restores_before_write();
  DROP FUNCTION english.review_version_load(text, text, text, english.review_manifest_row[]);
  -- The frozen-manifest triggers refuse every change, so they are dropped before their tables.
  DROP TABLE english.review_manifest;
  DROP TABLE english.review_versions;
  DROP FUNCTION english.review_frozen();
  DROP TYPE english.review_manifest_row;
END $$;
