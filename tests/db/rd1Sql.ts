import { fileURLToPath } from 'node:url';

/**
 * The RD-1 candidate SQL the database tests install into throw-away databases. By default the
 * unnumbered candidates in db/drafts (not migrations; never applied to a shared database). The two
 * environment variables remain as overrides for rehearsing another copy of the files.
 */
const draft = (name: string) => fileURLToPath(new URL(`../../db/drafts/${name}`, import.meta.url));
const list = (env: string | undefined, fallback: string[]) => env?.split(',').filter(Boolean) ?? fallback;

/** [diagram schema v8, D1 limits configuration] */
export const RD1_DUAL_AUTHOR_SQL = list(process.env.AA_RD1_DUAL_AUTHOR_SQL, [
  draft('rd1a_concept_diagrams.CANDIDATE_v8.sql'),
  draft('rd1a_concept_diagram_limits.CANDIDATE.sql'),
]);
export const RD1_BOOK_REVISIONS_SQL = list(process.env.AA_RD1_BOOK_REVISIONS_SQL, [
  draft('rd1_book_revisions.CANDIDATE.sql'),
]);
/** The explicit Admin permission for concept-diagram oversight (widens the 0006 CHECK). */
export const RD1_OVERSIGHT_SQL = [draft('rd1_admin_content_oversight.CANDIDATE.sql')];
export const RD1_OVERSIGHT_ROLLBACK_SQL = draft('rd1_admin_content_oversight_rollback.CANDIDATE.sql');
