-- Revert of migration 0038_rd1_book_revisions.sql. Kept in db/rollback; used only with written approval,
-- copied into db/migrations under the next number above the highest applied migration (never a reserved lower number). One statement.
-- Revisions carry no user content; dropping them only resets stale-form protection.
DO $rollback$
BEGIN
  LOCK TABLE book_revisions IN ACCESS EXCLUSIVE MODE;
  EXECUTE 'DROP TRIGGER book_revisions_forward_only ON book_revisions';
  EXECUTE 'DROP FUNCTION book_revisions_forward_only()';
  EXECUTE 'DROP TABLE book_revisions';
END $rollback$;
