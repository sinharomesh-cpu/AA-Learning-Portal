-- LOCAL CANDIDATE (configuration): RD-1 concept diagram size limits, D1. NOT A MIGRATION; the exact
-- text needs Product Owner approval before it is numbered.
-- D1 is an ACCEPTED PO decision: at most 40 concepts and 40 links, kept as configuration here so
-- that the limits can change without touching the diagram schema (only this function changes).
-- Option A (accepted): without this function, published diagrams stay readable and the
-- application refuses creating, editing and publishing; the schema itself refuses to publish
-- ("size limits are not configured (D1)"). Removed by rd1a_concept_diagram_limits_rollback.CANDIDATE.sql,
-- and by the diagram schema's rollback (DROP FUNCTION IF EXISTS).
CREATE FUNCTION concept_diagram_limits() RETURNS TABLE (max_nodes int, max_links int) LANGUAGE sql IMMUTABLE AS $$
  SELECT 40, 40  -- D1: 40 concepts, 40 links
$$;
