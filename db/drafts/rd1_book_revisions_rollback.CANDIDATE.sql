-- LOCAL CANDIDATE rollback for rd1_book_revisions.CANDIDATE.sql. NOT APPROVED. One statement.
-- Revisions carry no user content; dropping them only resets stale-form protection.
DO $rollback$
BEGIN
  LOCK TABLE book_revisions IN ACCESS EXCLUSIVE MODE;
  EXECUTE 'DROP TRIGGER book_revisions_forward_only ON book_revisions';
  EXECUTE 'DROP FUNCTION book_revisions_forward_only()';
  EXECUTE 'DROP TABLE book_revisions';
END $rollback$;
