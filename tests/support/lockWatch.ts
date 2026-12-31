import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, inject } from 'vitest';

/**
 * PO-29 / FL-1 (test-only, approved 30 Dec 2026): when a database test is still running after 5 seconds, record
 * what every database session is doing and which locks are waiting or blocking, so an intermittent hang leaves
 * evidence instead of only a timeout. Nothing here changes a test's behaviour or result.
 *
 * Output: one JSON line per slow test in AA_LOCK_WATCH_LOG (default test-results/lock-waits.jsonl), and one short
 * console line. Only pids, states, wait events, lock modes, object ids and the first 200 characters of each
 * running statement (synthetic test data only) are written; never a connection string.
 */
const require = createRequire(import.meta.url);
// A plain postgres.js client, never the runtime harness's routed one (which aliases the import).
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

export const lockWatch = {
  limitMs: Number(process.env.AA_LOCK_WATCH_MS ?? 5_000),
  out: process.env.AA_LOCK_WATCH_LOG ?? 'test-results/lock-waits.jsonl',
};
let sql: Pg | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const conn = () => (sql ??= pg(inject('databaseUrl'), { max: 1, onnotice: () => {}, idle_timeout: 5 }));

/** Takes one snapshot now and appends it to the log. Exported for the watcher's own test. */
export async function snapshot(file: string, test: string, startedAt: number) {
  const db = conn();
  const activity = await db`
    SELECT a.pid, a.datname AS db, a.state, a.wait_event_type, a.wait_event, pg_blocking_pids(a.pid) AS blocked_by,
           round(extract(epoch FROM clock_timestamp() - a.xact_start) * 1000)::int AS xact_ms,
           round(extract(epoch FROM clock_timestamp() - a.query_start) * 1000)::int AS query_ms,
           left(regexp_replace(a.query, '\\s+', ' ', 'g'), 200) AS query
    FROM pg_stat_activity a
    WHERE a.backend_type = 'client backend' AND a.pid <> pg_backend_pid() AND a.datname IS NOT NULL
    ORDER BY a.xact_start NULLS LAST`;
  const locks = await db`
    SELECT l.pid, l.locktype, l.mode, l.granted, l.database::text AS database, l.relation::text AS relation,
           l.transactionid::text AS xid
    FROM pg_locks l
    WHERE NOT l.granted
       OR l.pid IN (SELECT unnest(pg_blocking_pids(w.pid)) FROM pg_locks w WHERE NOT w.granted)`;
  // FL-1: the planner's view of the tables most changed since their last ANALYZE (stale statistics).
  const stats = await db`
    SELECT relname, n_live_tup::int AS live, n_mod_since_analyze::int AS changed_since_analyze,
           (last_analyze IS NOT NULL OR last_autoanalyze IS NOT NULL) AS analyzed
    FROM pg_stat_user_tables ORDER BY n_mod_since_analyze DESC LIMIT 12`;
  const waiting = activity.filter((r) => (r.blocked_by as number[]).length > 0).length;
  const entry = {
    at: new Date().toISOString(),
    file,
    test,
    elapsedMs: Date.now() - startedAt,
    waiting,
    activity,
    locks,
    stats,
  };
  mkdirSync(path.dirname(lockWatch.out), { recursive: true });
  appendFileSync(lockWatch.out, `${JSON.stringify(entry)}\n`);
  console.warn(
    `[lock-watch] ${file} > ${test}: still running after ${entry.elapsedMs} ms; ${waiting} session(s) waiting on a lock; see ${lockWatch.out}`,
  );
  return entry;
}

beforeEach((ctx) => {
  const file = path.relative(process.cwd(), ctx.task.file?.filepath ?? 'unknown');
  const started = Date.now();
  timer = setTimeout(() => {
    snapshot(file, ctx.task.name, started).catch((e: Error) =>
      console.warn(`[lock-watch] snapshot failed: ${e.message}`),
    );
  }, lockWatch.limitMs);
});
afterEach(() => clearTimeout(timer));
afterAll(async () => {
  await sql?.end({ timeout: 1 });
  sql = undefined;
});
