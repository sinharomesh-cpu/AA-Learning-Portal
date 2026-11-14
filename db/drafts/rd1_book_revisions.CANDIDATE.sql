-- LOCAL CANDIDATE (13 Nov 2026, NEW LOCAL IMPLEMENTATION). NOT APPROVED; local disposable
-- databases only; no migration number; not in db/migrations.
-- Stale-form protection (accepted PO decision, Rev 5): a monotonic, server-side revision per book,
-- advanced by every successful book change made in the per-book transaction (publish, children,
-- archive/restore, chapter split, chapter start/finish/edit/archive), in the same transaction and
-- under the per-book advisory lock (src/server/books.ts bookTransaction). A separate table (not a column of books) so that advancing it never
-- locks the books row that teacher concept-diagram writes hold FOR SHARE.
CREATE TABLE book_revisions (
  book_id  uuid PRIMARY KEY REFERENCES books (id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

-- The revision only ever moves forward (A -> B -> A is three revisions, never back to the first).
CREATE FUNCTION book_revisions_forward_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.book_id IS DISTINCT FROM OLD.book_id OR NEW.revision <= OLD.revision THEN
    RAISE EXCEPTION 'a book revision only moves forward' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER book_revisions_forward_only BEFORE UPDATE ON book_revisions
  FOR EACH ROW EXECUTE FUNCTION book_revisions_forward_only();
