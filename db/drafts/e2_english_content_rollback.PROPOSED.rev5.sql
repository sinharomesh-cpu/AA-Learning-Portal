-- PROPOSED ROLLBACK, REVISION 5 (NOT APPROVED, NOT A MIGRATION) for e2_english_content.PROPOSED.rev5.sql.
-- As Revision 4; only the function signatures follow the F-1 change (raw text token, not the stored hash).
-- Refuses, and changes nothing, once any core entry or block-list row exists (RD-1 rollback pattern), and
-- while the sense-restores extension (e2_sense_restores.PROPOSED.rev3.sql) is still installed: roll that
-- back first. Objects are dropped one by one and the schema with RESTRICT, so anything unexpected in
-- `english` makes the rollback fail rather than be dropped silently.
-- Not reversed on purpose: REVOKE CREATE ON SCHEMA public FROM PUBLIC (a hardening that other code does not
-- depend on). Audit rows stay (audit_events is append-only).
DO $$
BEGIN
  IF to_regclass('english.sense_restores') IS NOT NULL THEN
    RAISE EXCEPTION 'english.sense_restores is installed: roll back e2_sense_restores first; nothing changed';
  END IF;
  LOCK TABLE english.core_entries, english.blocklist IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM english.core_entries) OR EXISTS (SELECT 1 FROM english.blocklist) THEN
    RAISE EXCEPTION 'English dictionary content exists: rollback refused, nothing changed';
  END IF;
  DROP FUNCTION english.active_blocks();
  DROP FUNCTION english.entries_for_review(text);
  DROP FUNCTION english.block_lift(text, uuid, text);
  DROP FUNCTION english.block_add(text, text, text, text);
  DROP FUNCTION english.entry_retire(text, uuid, text);
  DROP FUNCTION english.entry_approve(text, uuid);
  DROP FUNCTION english.entry_update_draft(text, uuid, text, text, text, text, text);
  DROP FUNCTION english.entry_create_draft(text, text, text, text, text, text, text, uuid);
  DROP FUNCTION english.content_audit(uuid, text, jsonb);
  DROP VIEW english.entries_for_children;
  DROP TABLE english.blocklist;
  DROP TABLE english.core_entries;
  DROP TABLE english.levels;
  DROP FUNCTION english.is_blocked(text, text);
  DROP FUNCTION english.core_entries_before_write();
  DROP FUNCTION english.blocklist_before_write();
  DROP FUNCTION english.content_no_truncate();
  DROP FUNCTION english.levels_frozen();
  DROP FUNCTION english.content_writer();
  DROP FUNCTION english.content_end_write();
  DROP FUNCTION english.content_actor(text);
  DROP SCHEMA english RESTRICT;
END $$;
