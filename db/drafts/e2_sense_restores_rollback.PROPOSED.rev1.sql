-- PROPOSED ROLLBACK, REVISION 1 (NOT APPROVED, NOT A MIGRATION) for e2_sense_restores.PROPOSED.rev1.sql.
-- Refuses, and changes nothing, once any restore row exists (active or retired): restore history is
-- review evidence. Audit rows stay (append-only).
DO $$
BEGIN
  LOCK TABLE english.sense_restores IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM english.sense_restores) THEN
    RAISE EXCEPTION 'sense restores exist: rollback refused, nothing changed';
  END IF;
  DROP FUNCTION english.sense_restores_for_review(bytea);
  DROP FUNCTION english.active_restores();
  DROP FUNCTION english.sense_restore_retire(bytea, uuid, text);
  DROP FUNCTION english.sense_restore_add(bytea, text, text, text, text);
  DROP TABLE english.sense_restores;
  DROP FUNCTION english.sense_restores_before_write();
END $$;
