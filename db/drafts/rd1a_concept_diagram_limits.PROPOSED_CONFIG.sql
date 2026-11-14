-- PROPOSED CONFIGURATION, PENDING PO DECISION D1 (NOT APPROVED). RD-1 concept diagram size limits.
-- Kept OUT of the approval-ready baseline (rd1a_concept_diagrams.PROPOSED_v4.sql) at the BA's
-- request (review of Rev 3, 9 Nov 2026, §4). The values below are the proposal under discussion,
-- not a business rule. Without this function the baseline refuses to publish any diagram
-- ("size limits are not configured") and the application reports concept diagrams as unavailable.
-- To change the limits after a PO decision, only this function changes. Removed by the baseline's
-- rollback (DROP FUNCTION IF EXISTS).
CREATE FUNCTION concept_diagram_limits() RETURNS TABLE (max_nodes int, max_links int) LANGUAGE sql IMMUTABLE AS $$
  SELECT 40, 40  -- [PROPOSED D1] 40 concepts, 40 links
$$;
