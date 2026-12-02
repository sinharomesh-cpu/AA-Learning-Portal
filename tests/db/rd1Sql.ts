import { fileURLToPath } from 'node:url';

/**
 * RD-1 is in db/migrations (0038-0041), so every throw-away test database already has it. A test that
 * needs a database WITHOUT part of RD-1 removes it with the project's own revert files in db/rollback,
 * applied after the migrations (withoutRd1 in ./concurrency), in the order 0041, 0040, 0039, 0038.
 */
const rollback = (name: string) => fileURLToPath(new URL(`../../db/rollback/${name}`, import.meta.url));

export const REVERT_RD1_OVERSIGHT = rollback('0041_revert_rd1_admin_content_oversight.sql');
export const REVERT_RD1_LIMITS = rollback('0040_revert_rd1a_concept_diagram_limits.sql');
export const REVERT_RD1_DIAGRAMS = rollback('0039_revert_rd1a_concept_diagrams.sql');
export const REVERT_RD1_BOOK_REVISIONS = rollback('0038_revert_rd1_book_revisions.sql');

/** The concept-diagram schema removed (oversight permission, D1 limits, diagram schema); book revisions kept. */
export const WITHOUT_RD1_DIAGRAMS = [REVERT_RD1_OVERSIGHT, REVERT_RD1_LIMITS, REVERT_RD1_DIAGRAMS];
/** All of RD-1 removed: the schema of migrations 0001-0034. */
export const WITHOUT_RD1 = [...WITHOUT_RD1_DIAGRAMS, REVERT_RD1_BOOK_REVISIONS];

/** The oversight permission migration itself, re-applied by the test of that migration and its revert. */
export const RD1_OVERSIGHT_MIGRATION = fileURLToPath(
  new URL('../../db/migrations/0041_rd1_admin_content_oversight.sql', import.meta.url),
);
