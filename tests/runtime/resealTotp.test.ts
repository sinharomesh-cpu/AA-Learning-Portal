import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';
import { run as runScript, totp } from '../../scripts/reseal-totp.PROPOSED.mjs';

/**
 * DB-ROLE-2 §4.10 (PROPOSED, not authorised for any shared database): the TOTP re-seal procedure, rehearsed on a
 * throw-away database with synthetic factors in the legacy format. Proves: legacy factors stop working once the
 * application uses the database check (the merge precondition); stage + verify + switch make them work again
 * with the same authenticator; rollback restores the legacy value exactly; a wrong AUTH_SECRET stages nothing.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
const AUTH = 'synthetic-test-auth-secret-0123456789abcdef'; // pragma: allowlist secret (test-only value)
const RFC4648 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // pragma: allowlist secret (base32 alphabet, not a secret)
const b32 = (b: Buffer) => {
  let bits = 0,
    v = 0,
    o = '';
  for (const x of b) {
    v = (v << 8) | x;
    bits += 8;
    while (bits >= 5) {
      o += RFC4648[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits ? o + RFC4648[(v << (5 - bits)) & 31] : o;
};
function legacyEncrypt(raw: Buffer) {
  const key = Buffer.from(hkdfSync('sha256', AUTH, 'aa-pro', 'mfa-secret-v1', 32));
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(b32(raw), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
const code = (raw: Buffer, offset = 0) => String(totp(raw, Math.floor(Date.now() / 30_000) + offset)).padStart(6, '0');

let admin: Pg, owner: Pg, rt: Pg, dbName: string;
const factors: { id: string; raw: Buffer; legacy: Buffer }[] = [];
const logs: string[] = [];
const log = (s: string) => logs.push(s);
type Row = { ok: boolean; format: string };
const run = runScript as unknown as (step: string, sql: Pg, auth: string, log: (s: string) => void) => Promise<Row[]>;

async function check(id: string, c: string) {
  const t = randomBytes(32).toString('base64url');
  await rt`SELECT aa_security.session_create(${t}, ${id}, 'email', ${new Date()})`;
  try {
    const [r] = await rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t}, ${c}, false, ${new Date()}) AS r`;
    return r!.r;
  } catch (e) {
    return `error ${(e as { code?: string }).code}`;
  }
}

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_reseal_${randomBytes(4).toString('hex')}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName); // F-2 coverage run (AA_RUNTIME_F2=on)
  await owner.unsafe(await readFile('db/drafts/dbrole2_grants.PROPOSED.sql', 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
  const [boot] = await rt<
    { id: string }[]
  >`SELECT aa_security.owner_bootstrap('o@example.com', 'O', 'UTC', ${new Date()}) AS id`;
  const ids = [boot!.id];
  for (let i = 0; i < 2; i++) {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('admin', 'active', ${`a${i}-${randomBytes(3).toString('hex')}@example.com`}, 'A')
      RETURNING id`;
    ids.push(row!.id);
  }
  for (const id of ids) {
    const raw = randomBytes(20);
    const legacy = legacyEncrypt(raw);
    await owner`INSERT INTO mfa_factors (account_id, secret_enc, confirmed_at) VALUES (${id}, ${legacy}, now())`;
    factors.push({ id, raw, legacy });
  }
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

describe('DB-ROLE-2 TOTP re-seal rehearsal (synthetic, throw-away database)', () => {
  it('RS-01 inventory: three legacy factors, no secrets in the output', async () => {
    const inv = await run('inventory', owner, AUTH, log);
    expect(inv.map((r) => r.format)).toEqual(['legacy', 'legacy', 'legacy']);
    for (const f of factors) expect(logs.join('\n')).not.toContain(b32(f.raw));
  });

  it('RS-02 merge precondition: a legacy factor cannot pass the database check (the user would be locked out)', async () => {
    expect(await check(factors[0]!.id, code(factors[0]!.raw))).not.toBe('ok');
  });

  it('RS-03 a wrong AUTH_SECRET stages nothing', async () => {
    const res = await run('stage', owner, 'wrong-secret-wrong-secret-wrong-secret-0000', log);
    expect(res.every((r) => !r.ok)).toBe(true);
    const [n] = await owner<{ n: number }[]>`SELECT count(secret_sealed)::int AS n FROM mfa_factors`;
    expect(n!.n).toBe(0);
  });

  it('RS-04 stage and verify pass for every factor; secret_enc is untouched', async () => {
    expect((await run('stage', owner, AUTH, log)).every((r) => r.ok)).toBe(true);
    expect((await run('verify', owner, AUTH, log)).every((r) => r.ok)).toBe(true);
    for (const f of factors) {
      const [r] = await owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${f.id}`;
      expect(Buffer.compare(r!.s, f.legacy)).toBe(0);
    }
  });

  it('RS-05 switch: the same authenticator now passes the database check; runtime cannot read the legacy column', async () => {
    await run('switch', owner, AUTH, log);
    for (const [i, f] of factors.entries()) expect(await check(f.id, code(f.raw, i))).toBe('ok');
    await expect(rt`SELECT secret_enc_legacy FROM mfa_factors`).rejects.toMatchObject({ code: '42501' });
    const inv = await run('inventory', owner, AUTH, log);
    expect(inv.every((r) => r.format === 'sealed')).toBe(true);
  });

  it('RS-06 rollback restores the legacy ciphertext exactly', async () => {
    await run('rollback', owner, AUTH, log);
    for (const f of factors) {
      const [r] = await owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${f.id}`;
      expect(Buffer.compare(r!.s, f.legacy)).toBe(0);
    }
  });

  it('RS-07 no log line contains a secret, a code or the AUTH_SECRET', () => {
    const all = logs.join('\n');
    expect(all).not.toContain(AUTH);
    for (const f of factors) {
      expect(all).not.toContain(b32(f.raw));
      expect(all).not.toContain(f.raw.toString('hex'));
    }
  });
});
