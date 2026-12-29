#!/usr/bin/env node
/**
 * Applies the SQL files in db/migrations in name order (Phase 2, WP2-1).
 *
 * - Each file runs once, inside its own transaction, and is recorded in schema_migrations
 *   with a SHA-256 checksum.
 * - An already-applied file whose contents changed is refused: write a new migration instead.
 * - A Postgres advisory lock stops two runs from migrating at the same time.
 *
 * Usage: DATABASE_URL=postgres://… node scripts/db-migrate.mjs
 *
 * M2 preparation (PO-26; the protected migration workflow is NOT active):
 *   node scripts/db-migrate.mjs --list-files             file names and SHA-256, plus the manifest SHA-256;
 *                                                          never connects to a database
 *   DATABASE_URL=… node scripts/db-migrate.mjs --plan    read-only: applied, pending, checksum check
 *   --expect-manifest-sha <hex>                          with --plan or an apply: refuse unless the files are
 *                                                          exactly the approved set
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import postgres from 'postgres';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const LOCK_ID = 7_301_001; // arbitrary, fixed for AA Pro migrations

const NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

export async function listMigrations(dir = MIGRATIONS_DIR) {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const bad = names.filter((n) => !NAME_PATTERN.test(n));
  if (bad.length) throw new Error(`Migration file names must look like 0001_name.sql: ${bad.join(', ')}`);
  return Promise.all(
    names.map(async (name) => {
      const text = await readFile(path.join(dir, name), 'utf8');
      return { name, text, checksum: createHash('sha256').update(text).digest('hex') };
    }),
  );
}

/**
 * The manifest of a set of migration files: one line per file, `<sha256>  <name>`, in apply order, and the
 * SHA-256 of that text. The PO approves a manifest SHA; the workflow refuses any other set of files.
 */
/** @param {Array<{ name: string, checksum: string }>} migrations */
export function manifest(migrations) {
  const text = migrations.map((m) => `${m.checksum}  ${m.name}\n`).join('');
  return { text, sha: createHash('sha256').update(text).digest('hex') };
}

/** Refuses unless the migration files are exactly the approved set (when an expected manifest SHA is given). */
/**
 * @param {Array<{ name: string, checksum: string }>} migrations
 * @param {string | undefined} expectedSha
 */
export function assertManifest(migrations, expectedSha) {
  if (expectedSha === undefined) return;
  if (!/^[0-9a-f]{64}$/.test(expectedSha))
    throw new Error('The expected manifest SHA must be 64 lowercase hex characters.');
  const { sha } = manifest(migrations);
  if (sha !== expectedSha) throw new Error(`Migration files do not match the approved manifest (found ${sha}).`);
}

/**
 * Read-only plan (M2): which files are applied and which are pending, after checking that every applied file
 * is still present and unchanged. Runs in a READ ONLY transaction, so it can never change the database.
 */
/**
 * @param {import('postgres').Sql} sql
 * @param {{ dir?: string, expectManifestSha?: string }} [options]
 */
export async function plan(sql, { dir = MIGRATIONS_DIR, expectManifestSha } = {}) {
  const migrations = await listMigrations(dir);
  assertManifest(migrations, expectManifestSha);
  return sql.begin('read only', async (tx) => {
    const [{ exists }] = await tx`SELECT to_regclass('schema_migrations') IS NOT NULL AS exists`;
    const applied = exists
      ? new Map((await tx`SELECT name, checksum FROM schema_migrations`).map((r) => [r.name, r.checksum]))
      : new Map();
    const problems = [];
    for (const name of applied.keys()) {
      if (!migrations.some((m) => m.name === name)) problems.push(`Applied migration ${name} is missing from ${dir}`);
    }
    for (const m of migrations) {
      const previous = applied.get(m.name);
      if (previous && previous !== m.checksum) problems.push(`Migration ${m.name} was changed after it was applied.`);
    }
    if (problems.length) throw new Error(problems.join('\n'));
    return {
      applied: migrations.filter((m) => applied.has(m.name)).map((m) => m.name),
      pending: migrations.filter((m) => !applied.has(m.name)).map((m) => m.name),
      manifestSha: manifest(migrations).sha,
    };
  });
}

/**
 * Applies pending migrations with the given postgres.js client. Returns the names applied.
 * @param {import('postgres').Sql} sql
 * @param {{ dir?: string, log?: (line: string) => void, expectManifestSha?: string }} [options]
 */
export async function migrate(sql, { dir = MIGRATIONS_DIR, log = () => {}, expectManifestSha } = {}) {
  const migrations = await listMigrations(dir);
  assertManifest(migrations, expectManifestSha);
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK_ID})`;
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`;
    const applied = new Map((await tx`SELECT name, checksum FROM schema_migrations`).map((r) => [r.name, r.checksum]));
    for (const name of applied.keys()) {
      if (!migrations.some((m) => m.name === name)) throw new Error(`Applied migration ${name} is missing from ${dir}`);
    }
    const done = [];
    for (const m of migrations) {
      const previous = applied.get(m.name);
      if (previous) {
        if (previous !== m.checksum) {
          throw new Error(`Migration ${m.name} was changed after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      await tx.savepoint(async (sp) => {
        await sp.unsafe(m.text);
        await sp`INSERT INTO schema_migrations (name, checksum) VALUES (${m.name}, ${m.checksum})`;
      });
      log(`applied ${m.name}`);
      done.push(m.name);
    }
    return done;
  });
}

/** Command-line options (exported for tests). Unknown options are refused. */
/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ listFiles: boolean, plan: boolean, expectManifestSha: string | undefined }} */
  const opts = { listFiles: false, plan: false, expectManifestSha: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list-files') opts.listFiles = true;
    else if (a === '--plan') opts.plan = true;
    else if (a === '--expect-manifest-sha') {
      opts.expectManifestSha = argv[i + 1];
      i += 1;
      if (!opts.expectManifestSha) throw new Error('--expect-manifest-sha needs a value.');
    } else throw new Error(`Unknown option ${a}`);
  }
  if (opts.listFiles && opts.plan) throw new Error('Use either --list-files or --plan.');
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
  if (opts.listFiles) {
    const m = manifest(await listMigrations());
    process.stdout.write(m.text);
    console.log(`manifest-sha256 ${m.sha}`);
    return;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    if (opts.plan) {
      const p = await plan(sql, { expectManifestSha: opts.expectManifestSha });
      console.log(`manifest-sha256 ${p.manifestSha}`);
      console.log(`applied ${p.applied.length}`);
      for (const name of p.pending) console.log(`pending ${name}`);
      console.log(p.pending.length ? `${p.pending.length} migration(s) pending.` : 'Database is up to date.');
    } else {
      const done = await migrate(sql, { log: (line) => console.log(line), expectManifestSha: opts.expectManifestSha });
      console.log(done.length ? `${done.length} migration(s) applied.` : 'Database is up to date.');
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
