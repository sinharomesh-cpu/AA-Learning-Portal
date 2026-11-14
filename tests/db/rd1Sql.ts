import { fileURLToPath } from 'node:url';

/**
 * The RD-1 candidate SQL the database tests install into throw-away databases. By default the
 * unnumbered candidates in db/drafts (not migrations; never applied to a shared database). The two
 * environment variables remain as overrides for rehearsing another copy of the files.
 */
const draft = (name: string) => fileURLToPath(new URL(`../../db/drafts/${name}`, import.meta.url));
const list = (env: string | undefined, fallback: string[]) => env?.split(',').filter(Boolean) ?? fallback;

/** [diagram schema v7, D1 limits configuration] */
export const RD1_DUAL_AUTHOR_SQL = list(process.env.AA_RD1_DUAL_AUTHOR_SQL, [
  draft('rd1a_concept_diagrams.CANDIDATE_v7.sql'),
  draft('rd1a_concept_diagram_limits.PROPOSED_CONFIG.sql'),
]);
export const RD1_BOOK_REVISIONS_SQL = list(process.env.AA_RD1_BOOK_REVISIONS_SQL, [
  draft('rd1_book_revisions.CANDIDATE.sql'),
]);
