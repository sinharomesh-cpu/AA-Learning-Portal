-- LOCAL CANDIDATE rollback for rd1a_concept_diagram_limits.CANDIDATE.sql (D1). NOT A MIGRATION; needs Product Owner approval.
-- One statement. Removes only the D1 size-limit configuration. Effect (PO decision D1, Option A):
-- published concept diagrams stay readable; creating, editing and publishing are refused until the
-- configuration is applied again. No diagram, series or publication row is touched.
-- Fails (and changes nothing) if the function is not there.
DROP FUNCTION concept_diagram_limits();
