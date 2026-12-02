import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { uniq } from './helpers';

/**
 * Deterministic synchronisation for genuine multi-session tests (RD-1 remediation Rev 2, BA review
 * of 11 Nov 2026, §2). No test step waits for a fixed time: every step waits for an OBSERVED
 * database state (a session waiting on a named lock, held by a named session) and fails with the
 * name of the precondition that was not reached. Synthetic data only; each file uses its own
 * throw-away database, dropped afterwards.
 */
export type Pg = postgres.Sql<Record<string, unknown>>;

/** A fresh, migrated database on the test server; `extraSql` files are applied after the migrations. */
export async function freshDatabase(prefix: string, extraSql: string[] = []) {
  const name = `${prefix}_${uniq()}`;
  const base = new URL(inject('databaseUrl'));
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const u = new URL(base);
  u.pathname = `/${name}`;
  const url = u.toString();
  const sql: Pg = postgres(url, { max: 4, onnotice: () => {} });
  await migrate(sql);
  // Coexistence rehearsal only (never set in CI): other teams' not-yet-numbered SQL, such as TL-5
  // 0035 and the TL-4 draft, installed into every throw-away database before the files under test.
  for (const f of (process.env.AA_TEST_COEXIST_SQL ?? '').split(',').filter(Boolean)) {
    await sql.unsafe(await readFile(f, 'utf8'));
  }
  for (const f of extraSql) await sql.unsafe(await readFile(f, 'utf8'));
  const drop = async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  };
  return { name, url, sql, drop };
}

/**
 * A fresh, migrated database with part or all of RD-1 removed again: the given revert files from
 * db/rollback (see ./rd1Sql) are applied after the migrations, in the order given.
 */
export const withoutRd1 = (prefix: string, reverts: string[]) => freshDatabase(prefix, reverts);

/**
 * A connection pool for one actor, recognisable in pg_stat_activity by its application_name.
 * `deadlockTimeout` (superuser setting; the local and CI test servers connect as postgres) decides
 * which session of a deadlock detects it, and so which one PostgreSQL aborts: the one whose
 * deadlock_timeout expires first while the cycle exists.
 */
export function actor(
  url: string,
  app: string,
  opts: { max?: number; deadlockTimeout?: string; settings?: Record<string, string> } = {},
): Pg {
  // `settings`: session planner settings for this actor only (see PHYSICAL_ORDER / INDEX_ORDER).
  const connection: Record<string, string> = { ...opts.settings, application_name: app };
  if (opts.deadlockTimeout) connection.deadlock_timeout = opts.deadlockTimeout;
  return postgres(url, { max: opts.max ?? 1, onnotice: () => {}, connection });
}

/**
 * Pinning the ORDER in which a session's lock statements visit rows (14 Nov 2026).
 *
 * A statement such as `SELECT ... FOR UPDATE` with no ORDER BY locks rows in the order its plan
 * returns them, and the planner is free to change that plan as table statistics change. A test that
 * builds a deadlock cycle from two sessions visiting the same rows in opposite orders must therefore
 * not leave the plan to chance. These session settings remove the choice for one actor:
 *  - PHYSICAL_ORDER: sequential scans joined by nested loops only, so rows come in heap (ctid) order;
 *  - INDEX_ORDER: index scans, so rows come in index-key order.
 * They change only how the actor's own session plans its queries; the application code, the SQL it
 * sends and the server's locking and deadlock detection are exactly what production runs.
 */
export const PHYSICAL_ORDER: Record<string, string> = {
  enable_seqscan: 'on',
  enable_nestloop: 'on',
  enable_indexscan: 'off',
  enable_indexonlyscan: 'off',
  enable_bitmapscan: 'off',
  enable_hashjoin: 'off',
  enable_mergejoin: 'off',
};
// Every relevant setting is stated, on or off: a setting left unstated would fall back to the
// role's or database's default, and the pin would again depend on the environment.
export const INDEX_ORDER: Record<string, string> = {
  enable_indexscan: 'on',
  enable_seqscan: 'off',
  enable_bitmapscan: 'off',
};

export interface LockWait {
  pid: number;
  app: string;
  locktype: string;
  relation: string | null;
  mode: string;
  blockers: number[];
}

/** Every ungranted lock request in this database, with the pids blocking it. */
export async function lockWaits(observer: Pg): Promise<LockWait[]> {
  return observer<LockWait[]>`
    SELECT a.pid, a.application_name AS app, l.locktype, l.relation::regclass::text AS relation, l.mode,
           pg_blocking_pids(a.pid) AS blockers
    FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
    WHERE a.datname = current_database()
    ORDER BY a.pid`;
}

/** pids of an actor's open connections. */
export async function pidsOf(observer: Pg, app: string): Promise<number[]> {
  const rows = await observer<Array<{ pid: number }>>`
    SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = ${app}`;
  return rows.map((r) => r.pid);
}

/** The lock-wait kinds a test can require. */
export type WaitKind =
  | { relation: string } // a table lock, e.g. the parent's audit insert held by LOCK TABLE ... IN SHARE MODE
  | { advisory: true } // pg_advisory_xact_lock (F-1 v2 per-book lock)
  | { row: true }; // a row lock (transactionid or tuple)

function matches(w: LockWait, kind: WaitKind): boolean {
  if ('relation' in kind) return w.locktype === 'relation' && w.relation === kind.relation;
  if ('advisory' in kind) return w.locktype === 'advisory';
  return w.locktype === 'transactionid' || w.locktype === 'tuple';
}

/**
 * Waits until `app` has a lock request of `kind` waiting (optionally blocked by one of `blockedBy`'s
 * pids), polling the catalogue. Throws "Concurrency precondition not reached: <what>" with the last
 * observation if the state is not reached within `withinMs` (a failure bound, not a sleep).
 */
export async function untilWaiting(
  observer: Pg,
  what: string,
  app: string,
  kind: WaitKind,
  opts: { blockedBy?: string; withinMs?: number; settled?: Promise<unknown> } = {},
): Promise<LockWait> {
  const deadline = Date.now() + (opts.withinMs ?? 10_000);
  let done = false;
  void opts.settled?.then(
    () => (done = true),
    () => (done = true),
  );
  let last: LockWait[] = [];
  for (;;) {
    last = await lockWaits(observer);
    const blockers = opts.blockedBy ? await pidsOf(observer, opts.blockedBy) : null;
    const hit = last.find(
      (w) => w.app === app && matches(w, kind) && (!blockers || w.blockers.some((b) => blockers.includes(b))),
    );
    if (hit) return hit;
    if (done) {
      throw new Error(`Concurrency precondition not reached: ${what} (the operation finished without waiting)`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Concurrency precondition not reached: ${what}. Waiting sessions seen: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Fails if `app` is waiting on any lock right now (used to prove "not blocked"). */
export async function assertNotWaiting(observer: Pg, what: string, app: string): Promise<void> {
  const w = (await lockWaits(observer)).filter((x) => x.app === app);
  if (w.length) throw new Error(`Concurrency expectation failed: ${what}. Lock waits: ${JSON.stringify(w)}`);
}

/**
 * Awaits `p`, failing as soon as `app` is seen waiting on a lock: proves an operation completed
 * WITHOUT being held behind another session (no time threshold), and never hangs when it is.
 */
export async function completesWithoutWaiting<T>(observer: Pg, what: string, app: string, p: Promise<T>): Promise<T> {
  const s = settle(p);
  let done = false;
  void s.then(() => (done = true));
  while (!done) {
    const w = (await lockWaits(observer)).filter((x) => x.app === app);
    if (w.length && !done)
      throw new Error(`Concurrency expectation failed: ${what} (it is waiting on a lock: ${JSON.stringify(w)})`);
    await new Promise((r) => setTimeout(r, 5));
  }
  const r = await s;
  if (!r.ok) throw new Error(`${what}: failed with ${r.code ?? ''} ${r.message}`);
  return r.value;
}

export type Settled<T> = { ok: true; value: T } | { ok: false; code: string | undefined; message: string };

export function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (e: unknown) => ({
      ok: false as const,
      code: (e as { code?: string }).code,
      message: (e as Error).message,
    }),
  );
}

/** True while `p` has not settled (checked after the current event-loop turn). */
export async function pending(p: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending');
  const r = await Promise.race([
    p.then(
      () => null,
      () => null,
    ),
    new Promise((res) => setImmediate(() => res(marker))),
  ]);
  return r === marker;
}
