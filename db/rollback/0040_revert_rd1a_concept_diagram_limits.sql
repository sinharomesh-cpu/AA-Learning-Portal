-- Revert of migration 0040_rd1a_concept_diagram_limits.sql (D1). Kept in db/rollback; used only with
-- written approval, copied into db/migrations under the next number above the highest applied migration (never a reserved lower number).
-- One statement. Removes only the D1 size-limit configuration. Effect (PO decision D1, Option A):
-- published concept diagrams stay readable; creating, editing and publishing are refused until the
-- configuration is applied again. No diagram, series or publication row is touched.
-- Fails (and changes nothing) if the function is not there.
DROP FUNCTION concept_diagram_limits();
