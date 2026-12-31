import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeAfterApply, parseArgs } from '../../scripts/db-analyze.mjs';
import { listMigrations, manifest, MIGRATIONS_DIR } from '../../scripts/db-migrate.mjs';
import { freshDatabase, type Pg } from './concurrency';

/**
 * PO-37 Option A (approved 30 Dec 2026): the post-apply ANALYZE step of the inactive M2 workflow.
 * MA-01 analyses an up-to-date database and reports the statistics state before and after;
 * MA-02 refuses (and analyses nothing) when a migration is pending, i.e. after a failed or partial apply;
 * MA-03 refuses a changed applied file or an unapproved manifest; MA-04 never writes schema_migrations and is
 * safe to repeat; MA-05 the command line prints no connection string. Throw-away databases only.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let dir: string;
const migrations = async () =>
  (
    await sql<
      { s: string }[]
    >`SELECT string_agg(name || ':' || checksum, ',' ORDER BY name) AS s FROM schema_migrations`
  )[0]!.s;
const analysedAt = async (table: string) =>
  (
    await sql<{ t: Date | null }[]>`
      SELECT COALESCE(last_analyze, last_autoanalyze) AS t FROM pg_stat_user_tables WHERE relname = ${table}`
  )[0]?.t ?? null;
beforeAll(async () => {
  db = await freshDatabase('aa_m2analyze');
  sql = db.sql;
  dir = await mkdtemp(path.join(tmpdir(), 'aa-m2a-'));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
}, 120_000);
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('M2 post-apply ANALYZE (PO-37 Option A)', () => {
  it('MA-01 an up-to-date database is analysed; before/after statistics state is reported', async () => {
    const good = manifest(await listMigrations()).sha;
    const r = await analyzeAfterApply(sql, { expectManifestSha: good });
    expect(r.manifestSha).toBe(good);
    expect(r.before.tables).toBeGreaterThan(40);
    expect(r.after.tables).toBe(r.before.tables);
    expect(r.after.never_analysed).toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(await analysedAt('accounts')).not.toBeNull();
  });

  it('MA-02 a pending migration (failed or partial apply) is refused and nothing is analysed', async () => {
    await writeFile(path.join(dir, '9999_m2a_probe.sql'), 'CREATE TABLE m2a_probe (x int);');
    await sql`CREATE TABLE m2a_untouched (x int)`;
    await expect(analyzeAfterApply(sql, { dir })).rejects.toThrow(
      /Refusing to ANALYZE: 1 migration\(s\) still pending/,
    );
    expect(await analysedAt('m2a_untouched')).toBeNull();
    await rm(path.join(dir, '9999_m2a_probe.sql'));
  });

  it('MA-03 a changed applied file or an unapproved manifest is refused before any ANALYZE', async () => {
    const wrong = '0'.repeat(64);
    await expect(analyzeAfterApply(sql, { expectManifestSha: wrong })).rejects.toThrow(/approved manifest/);
    const first = (await listMigrations(dir))[0]!.name as string;
    await writeFile(path.join(dir, first), '-- changed\n', { flag: 'a' });
    await expect(analyzeAfterApply(sql, { dir })).rejects.toThrow(/was changed after it was applied/);
    await cp(path.join(MIGRATIONS_DIR, first), path.join(dir, first));
    expect(await analysedAt('m2a_untouched')).toBeNull();
  });

  it('MA-04 ANALYZE never writes schema_migrations (order and checksums unchanged) and can be repeated', async () => {
    const before = await migrations();
    await analyzeAfterApply(sql);
    await analyzeAfterApply(sql);
    expect(await migrations()).toBe(before);
  });

  it('MA-05 command line: unknown options refused; the output never contains the connection string', () => {
    expect(() => parseArgs(['--force'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['--expect-manifest-sha'])).toThrow(/needs a value/);
    const url = new URL(db.url);
    const out = execFileSync('node', ['scripts/db-analyze.mjs'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', DATABASE_URL: db.url } as unknown as NodeJS.ProcessEnv,
    });
    const j = JSON.parse(out.trim().split('\n').at(-1)!) as { status: string; after: { never_analysed: number } };
    expect(j.status).toBe('ok');
    expect(j.after.never_analysed).toBe(0);
    expect(out).not.toContain(url.host);
    expect(out).not.toContain('postgres://');
  });
});
