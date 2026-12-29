import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listMigrations, manifest, MIGRATIONS_DIR, migrate, parseArgs, plan } from '../../scripts/db-migrate.mjs';
import { freshDatabase, type Pg } from './concurrency';

/**
 * M2 preparation (PO-26): the read-only plan, manifest verification and command-line flags the protected
 * migration workflow will use. MP-01..08 on throw-away databases and a temporary copy of db/migrations.
 * Nothing here touches TEST, shared or production.
 */
let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
let dir: string;
beforeAll(async () => {
  db = await freshDatabase('aa_m2plan');
  sql = db.sql;
  dir = await mkdtemp(path.join(tmpdir(), 'aa-m2-'));
  await cp(MIGRATIONS_DIR, dir, { recursive: true });
}, 120_000);
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});
const count = async () => (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM schema_migrations`)[0]!.n;

describe('M2 migrate: manifest, read-only plan, flags', () => {
  it('MP-01 the manifest lists every file with its SHA-256 in apply order; its own SHA identifies the set', async () => {
    const ms = await listMigrations();
    const m = manifest(ms);
    const lines = m.text.trim().split('\n');
    expect(lines).toHaveLength(ms.length);
    expect(lines[0]).toMatch(/^[0-9a-f]{64} {2}0001_[a-z0-9_]+\.sql$/);
    expect(m.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest(await listMigrations()).sha).toBe(m.sha); // deterministic
    // 0033 checksum unchanged (standing constraint).
    expect(ms.find((x: { name: string }) => x.name.startsWith('0033_'))!.checksum.startsWith('3be71d01')).toBe(true);
  });

  it('MP-02 the plan of an up-to-date database: nothing pending, and it wrote nothing', async () => {
    const before = await count();
    const p = await plan(sql);
    expect(p.pending).toEqual([]);
    expect(p.applied).toHaveLength(before);
    expect(await count()).toBe(before);
  });

  it('MP-03 the plan runs READ ONLY: a write inside it would fail', async () => {
    // The transaction mode plan() uses (postgres.js `begin('read only')`) really refuses writes.
    await expect(sql.begin('read only', (tx) => tx`CREATE TABLE m2_probe_ro (x int)`)).rejects.toThrow(/read-only/);
    // A new file in a copy of the directory shows as pending, and the plan does not apply it.
    await writeFile(path.join(dir, '9999_m2_probe.sql'), 'CREATE TABLE m2_probe (x int);');
    const p = await plan(sql, { dir });
    expect(p.pending).toEqual(['9999_m2_probe.sql']);
    expect(await sql`SELECT 1 FROM pg_class WHERE relname = 'm2_probe'`).toHaveLength(0);
  });

  it('MP-04 a changed applied file is refused by the plan and by apply, and nothing is written', async () => {
    const first = (await readdir(dir)).sort()[0]!;
    await writeFile(path.join(dir, first), '-- changed\n', { flag: 'a' });
    const before = await count();
    await expect(plan(sql, { dir })).rejects.toThrow(`Migration ${first} was changed after it was applied.`);
    await expect(migrate(sql, { dir })).rejects.toThrow(/was changed after it was applied/);
    expect(await count()).toBe(before);
    await cp(path.join(MIGRATIONS_DIR, first), path.join(dir, first));
  });

  it('MP-05 an applied file missing from the directory is refused by the plan', async () => {
    const last = (await listMigrations()).at(-1)!.name as string;
    await rm(path.join(dir, last));
    await expect(plan(sql, { dir })).rejects.toThrow(`Applied migration ${last} is missing`);
    await cp(path.join(MIGRATIONS_DIR, last), path.join(dir, last));
  });

  it('MP-06 a manifest SHA other than the approved one is refused before any database work', async () => {
    const good = manifest(await listMigrations(dir)).sha;
    const wrong = good.replace(/^./, (c: string) => (c === '0' ? '1' : '0'));
    const before = await count();
    await expect(plan(sql, { dir, expectManifestSha: wrong })).rejects.toThrow(/do not match the approved manifest/);
    await expect(migrate(sql, { dir, expectManifestSha: wrong })).rejects.toThrow(/approved manifest/);
    await expect(plan(sql, { dir, expectManifestSha: 'not-hex' })).rejects.toThrow(/64 lowercase hex/);
    expect(await count()).toBe(before);
    expect(await sql`SELECT 1 FROM pg_class WHERE relname = 'm2_probe'`).toHaveLength(0);
  });

  it('MP-07 with the approved manifest, apply runs the pending file once; the plan then shows nothing pending', async () => {
    const good = manifest(await listMigrations(dir)).sha;
    expect(await migrate(sql, { dir, expectManifestSha: good })).toEqual(['9999_m2_probe.sql']);
    expect(await migrate(sql, { dir, expectManifestSha: good })).toEqual([]);
    expect((await plan(sql, { dir, expectManifestSha: good })).pending).toEqual([]);
  });

  it('MP-08 command line: --list-files never needs a database; unknown or conflicting options are refused', () => {
    const out = execFileSync('node', ['scripts/db-migrate.mjs', '--list-files'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' } as unknown as NodeJS.ProcessEnv, // no DATABASE_URL at all
    });
    expect(out.trim().split('\n').at(-1)).toMatch(/^manifest-sha256 [0-9a-f]{64}$/);
    expect(parseArgs(['--plan', '--expect-manifest-sha', 'a'.repeat(64)])).toEqual({
      listFiles: false,
      plan: true,
      expectManifestSha: 'a'.repeat(64),
    });
    expect(() => parseArgs(['--plan', '--list-files'])).toThrow(/either/);
    expect(() => parseArgs(['--expect-manifest-sha'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--force'])).toThrow(/Unknown option/);
  });
});
