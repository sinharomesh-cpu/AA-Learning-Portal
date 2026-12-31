/**
 * Runtime-role harness (DB-ROLE, BA review 28 Dec 2026 §7). TEST HARNESS ONLY, never used by the app.
 *
 * In the runtime run, `postgres` is aliased to this module (vitest.runtime.config.mts). Every pool
 * that tests or application code open is the driver's own pool on the test server's admin
 * connection (owner / test set-up), and each statement is classified by its call site:
 *
 * - tests/, scripts/ (migrations) or anything else outside src/: runs with the admin privileges
 *   (fixtures, migrations, catalog checks), exactly as in the ordinary run;
 * - src/ (application code): runs as `aa_runtime`, holding only the grants of the file under test:
 *     a statement on a pool     -> its own transaction, `SET LOCAL ROLE aa_runtime`, the statement;
 *     a transaction it opens    -> `SET LOCAL ROLE aa_runtime` first, so all of it runs as aa_runtime;
 *     a statement inside a transaction a TEST opened -> `SET ROLE aa_runtime`, the statement,
 *                                  `RESET ROLE` (serialised on that connection).
 * Privilege checks use the current role, so application statements get aa_runtime's privileges
 * and nothing else. Each pool keeps ONE kind of backend, so tests that identify "their" session
 * (pg_backend_pid, pg_blocking_pids, application_name) still watch the session doing the work, and
 * connection settings such as deadlock_timeout apply to it as in the ordinary run.
 *
 * Statements are the driver's own query objects (only their execution is redirected), so query
 * fragments, helpers such as sql(ids), values() and raw() keep working.
 *
 * Grants: every database the run creates gets the harness event trigger (./harnessDb.ts), which
 * applies the grants of the file under test to each table as it is created.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHarness } from './harnessDb';

const require = createRequire(import.meta.url);
// The real driver (CommonJS build), loaded by path so this alias does not loop.
const real = require(require.resolve('postgres')) as typeof import('postgres');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const APP = `${ROOT}${path.sep}src${path.sep}`;
const SELF = fileURLToPath(import.meta.url);
export const RUNTIME_ROLE = 'aa_runtime';

Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 60);

type Real = ReturnType<typeof real>;
type Opts = Parameters<typeof real>[1];
type AnyQuery = { then: (a?: unknown, b?: unknown) => Promise<unknown>; isRaw?: unknown } & Record<string, unknown>;
type Call = (...a: unknown[]) => AnyQuery;

export const counts = { app: 0, appInTestTx: 0, fixture: 0 };

/** True when the first frame outside the driver and this harness is application code (src/). */
export function calledFromApp(stack: string | undefined = new Error().stack): boolean {
  for (const raw of (stack ?? '').split('\n').slice(1)) {
    const line = raw.replace(/^\s*at\s+(async\s+)?/, '');
    if (line.includes(`${path.sep}node_modules${path.sep}`) || line.includes(SELF) || line.startsWith('node:'))
      continue;
    if (!/[\\/]/.test(line)) continue; // anonymous or native frames
    return line.includes(APP);
  }
  return false;
}

const isTemplate = (a: unknown): a is TemplateStringsArray => Array.isArray(a) && 'raw' in (a as object);
const CREATE_DB = /^\s*CREATE\s+DATABASE\s+"?([a-z0-9_]+)"?/i;

/** Runs `after` once the query has completed, keeping the driver's own query object. */
function thenAfter(q: AnyQuery, after: () => Promise<void>): AnyQuery {
  const orig = q.then.bind(q);
  q.then = (a?: unknown, b?: unknown) => orig((v: unknown) => after().then(() => v)).then(a as never, b as never);
  return q;
}

/** Redirects the execution of an application statement on a pool into its own aa_runtime transaction. */
function asRuntimeStatement(pool: Real, q: AnyQuery, issue: (tx: Real) => AnyQuery): AnyQuery {
  let started: Promise<unknown> | undefined;
  q.then = (a?: unknown, b?: unknown) => {
    started ??= pool.begin(async (tx): Promise<unknown> => {
      await tx.unsafe(`SET LOCAL ROLE ${RUNTIME_ROLE}`);
      const tq = issue(tx as unknown as Real);
      if (q.isRaw) tq.isRaw = q.isRaw; // values() / raw() were asked for on the original
      return await (tq as unknown as Promise<unknown>);
    }) as unknown as Promise<unknown>;
    return started.then(a as never, b as never);
  };
  return q;
}

/** A test-owned transaction / reserved connection, with application statements switched to aa_runtime. */
function mixed(conn: Real, adminUrl: string): Real {
  let chain: Promise<unknown> = Promise.resolve();
  const serialise = (q: AnyQuery, asApp: boolean): AnyQuery => {
    const orig = q.then.bind(q);
    let started: Promise<unknown> | undefined;
    q.then = (a?: unknown, b?: unknown) => {
      started ??= (() => {
        const run = chain.then(async () => {
          if (!asApp) return orig();
          counts.appInTestTx++;
          await conn.unsafe(`SET ROLE ${RUNTIME_ROLE}`);
          let ok = false;
          try {
            const r = await orig();
            ok = true;
            return r;
          } finally {
            try {
              await conn.unsafe('RESET ROLE');
            } catch (e) {
              if (ok) throw e; // a failed statement aborted the transaction; its own error is reported
            }
          }
        });
        chain = run.catch(() => {});
        return run;
      })();
      return started.then(a as never, b as never);
    };
    return q;
  };
  const fn = function (first: unknown, ...rest: unknown[]) {
    const q = (conn as unknown as Call)(first, ...rest);
    if (!isTemplate(first)) return q; // helper value such as sql(ids): never executed itself
    const app = calledFromApp();
    if (!app) counts.fixture++;
    return serialise(q, app);
  };
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === 'unsafe')
        return (q: string, args?: unknown[], o?: unknown) => {
          const app = calledFromApp();
          if (!app) counts.fixture++;
          const query = conn.unsafe(q, args as never, o as never) as unknown as AnyQuery;
          const m = app ? null : CREATE_DB.exec(q);
          return serialise(m ? thenAfter(query, () => installHarness(adminUrl, m[1]!)) : query, app);
        };
      if (prop === 'savepoint')
        return (...a: unknown[]) => {
          const cb = a[a.length - 1] as (sp: Real) => unknown;
          const wrap = (sp: unknown) => cb(mixed(sp as Real, adminUrl));
          const c = conn as unknown as { savepoint: (...x: unknown[]) => unknown };
          return a.length > 1 ? c.savepoint(a[0], wrap) : c.savepoint(wrap);
        };
      const v = (conn as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(conn) : v;
    },
    apply(_t, thisArg, args) {
      return (fn as (...x: unknown[]) => unknown).apply(thisArg, args);
    },
  }) as unknown as Real;
}

/** The aliased `postgres(url, options)`. */
export default function routedPostgres(url?: string | Opts, options?: Opts): Real {
  if (typeof url !== 'string') throw new Error('The runtime harness needs an explicit connection URL.');
  const pool = real(url, options);

  const fn = function (first: unknown, ...rest: unknown[]) {
    const q = (pool as unknown as Call)(first, ...rest);
    if (!isTemplate(first)) return q;
    if (!calledFromApp()) {
      counts.fixture++;
      return q;
    }
    counts.app++;
    return asRuntimeStatement(pool, q, (tx) => (tx as unknown as Call)(first, ...rest));
  };

  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === 'begin')
        return (...a: unknown[]) => {
          const cb = a[a.length - 1] as (tx: Real) => unknown;
          const begin = (body: (tx: Real) => unknown) =>
            a.length > 1 ? pool.begin(a[0] as string, body as never) : pool.begin(body as never);
          if (calledFromApp()) {
            counts.app++;
            return begin(async (tx) => {
              await tx.unsafe(`SET LOCAL ROLE ${RUNTIME_ROLE}`);
              return cb(tx);
            });
          }
          counts.fixture++;
          return begin((tx) => cb(mixed(tx, url)));
        };
      if (prop === 'reserve')
        return async () => {
          if (calledFromApp())
            throw new Error('Runtime harness: application code reserving a connection is not supported.');
          return mixed((await pool.reserve()) as unknown as Real, url);
        };
      if (prop === 'unsafe')
        return (q: string, args?: unknown[], o?: unknown) => {
          const query = pool.unsafe(q, args as never, o as never) as unknown as AnyQuery;
          if (calledFromApp()) {
            counts.app++;
            return asRuntimeStatement(
              pool,
              query,
              (tx) => tx.unsafe(q, args as never, o as never) as unknown as AnyQuery,
            );
          }
          counts.fixture++;
          const m = CREATE_DB.exec(q);
          return m ? thenAfter(query, () => installHarness(url, m[1]!)) : query;
        };
      const v = (pool as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(pool) : v;
    },
    apply(_t, thisArg, args) {
      return (fn as (...x: unknown[]) => unknown).apply(thisArg, args);
    },
  }) as unknown as Real;
}
