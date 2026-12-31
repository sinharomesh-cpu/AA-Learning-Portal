#!/usr/bin/env node
/**
 * M2 post-apply statistics refresh (PO-37 Option A, approved 30 Dec 2026). The protected migration workflow runs
 * this as its LAST step, only after the apply step and the read-only plan after apply have both succeeded. The
 * workflow is NOT active.
 *
 * Safety:
 *  - It first runs the same read-only plan as `db-migrate.mjs --plan` (checksums of every applied file, optional
 *    approved manifest SHA). If any migration is still pending, a file changed or the manifest differs, it refuses
 *    and does not analyse: a failed or partial apply can never be reported as a successful ANALYZE.
 *  - It never writes schema_migrations and never changes migration order or checksums; ANALYZE only refreshes the
 *    planner statistics (pg_statistic, pg_class.reltuples) and is safe to repeat.
 *  - Output: a JSON summary (tables, statistics state before and after, duration). It never prints the URL.
 *
 * Usage: DATABASE_URL=… node scripts/db-analyze.mjs [--expect-manifest-sha <hex>]
 * Exit codes: 0 analysed; 1 refused or failed (the job fails; see docs/M2_migration_workflow.md for reruns).
 */
import postgres from 'postgres';
import { pathToFileURL } from 'node:url';
import { MIGRATIONS_DIR, plan } from './db-migrate.mjs';

/** Statistics state of the user tables (count only, no data). */
async function statsState(sql) {
  const [r] = await sql`
    SELECT count(*)::int AS tables,
           count(*) FILTER (WHERE last_analyze IS NULL AND last_autoanalyze IS NULL)::int AS never_analysed,
           COALESCE(sum(n_mod_since_analyze), 0)::bigint::text AS changed_since_analyze
    FROM pg_stat_user_tables`;
  return r;
}

/**
 * @param {import('postgres').Sql} sql
 * @param {{ dir?: string, expectManifestSha?: string, now?: () => number }} [options]
 */
export async function analyzeAfterApply(sql, { dir = MIGRATIONS_DIR, expectManifestSha, now = Date.now } = {}) {
  const p = await plan(sql, { dir, expectManifestSha }); // read-only; throws on a changed or missing file
  if (p.pending.length) {
    throw new Error(`Refusing to ANALYZE: ${p.pending.length} migration(s) still pending (${p.pending.join(', ')}).`);
  }
  const before = await statsState(sql);
  const started = now();
  await sql`ANALYZE`;
  const durationMs = now() - started;
  // pg_stat counters are updated asynchronously; ask for a fresh snapshot of this session's view.
  await sql`SELECT pg_stat_clear_snapshot()`;
  const after = await statsState(sql);
  return { manifestSha: p.manifestSha, applied: p.applied.length, before, after, durationMs };
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ expectManifestSha: string | undefined }} */
  const opts = { expectManifestSha: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--expect-manifest-sha') {
      opts.expectManifestSha = argv[i + 1];
      i += 1;
      if (!opts.expectManifestSha) throw new Error('--expect-manifest-sha needs a value.');
    } else throw new Error(`Unknown option ${argv[i]}`);
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const startedAt = new Date().toISOString();
  try {
    const r = await analyzeAfterApply(sql, { expectManifestSha: opts.expectManifestSha });
    console.log(JSON.stringify({ step: 'post-apply ANALYZE', status: 'ok', startedAt, ...r }));
  } catch (error) {
    console.error(
      JSON.stringify({
        step: 'post-apply ANALYZE',
        status: 'failed',
        startedAt,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
