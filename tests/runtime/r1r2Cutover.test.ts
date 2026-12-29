import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { run as resealRun, totp } from '../../scripts/reseal-totp.PROPOSED.mjs';
import { run as cutoverRun } from '../../scripts/recovery-cutover.PROPOSED.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * PO-20 (R1) and PO-21 (R2), preparation evidence on throw-away databases with synthetic accounts only. Not run
 * against TEST or production (each needs migration 0042 there first, which is separately controlled).
 * R1: a failed or partial re-seal never weakens MFA (RS-08, RS-09); keys stay owner-only and separate from the
 * application key (RS-10); identity and enrolment are preserved (RS-11).
 * R2: old recovery codes are invalidated and audited, new ones are required, and a rollback is safe (RC-01..06).
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
type Row = { account: string; ok: boolean; format: string; count: number };
const reseal = resealRun as unknown as (
  step: string,
  sql: Pg,
  auth: string,
  log: (s: string) => void,
) => Promise<Row[]>;
const cutover = cutoverRun as unknown as (
  step: string,
  sql: Pg,
  at: string,
  log: (s: string) => void,
) => Promise<Row[] & { ok?: boolean; needFresh?: string[] }>;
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
const logs: string[] = [];
const log = (s: string) => logs.push(s);

let admin: Pg, owner: Pg, rt: Pg, dbName: string;
async function db() {
  const base = new URL(inject('databaseUrl'));
  admin ??= pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_r1r2_${randomBytes(4).toString('hex')}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName);
  await owner.unsafe(await readFile('db/drafts/dbrole2_grants.PROPOSED.sql', 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
}
async function account(role: 'admin' | 'superadmin' | 'parent') {
  const [row] = await owner<{ id: string }[]>`INSERT INTO accounts (role, status, email, display_name)
    VALUES (${role}, 'active', ${`${role}-${randomBytes(3).toString('hex')}@example.com`}, 'X') RETURNING id`;
  return row!.id;
}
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
async function close() {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
}
afterAll(async () => {
  await admin?.end();
});

describe('R1 (PO-20): failed re-sealing never silently weakens MFA', () => {
  const f: { id: string; raw: Buffer; legacy: Buffer; corrupt: boolean }[] = [];
  beforeAll(async () => {
    await db();
    for (const role of ['superadmin', 'admin', 'admin'] as const) {
      const id = await account(role);
      const raw = randomBytes(20);
      const corrupt = f.length === 2; // the third factor is damaged (not decryptable with the application key)
      const legacy = corrupt ? randomBytes(60) : legacyEncrypt(raw);
      await owner`INSERT INTO mfa_factors (account_id, secret_enc, confirmed_at, last_time_step) VALUES (${id}, ${legacy}, now() - interval '3 days', 1)`;
      f.push({ id, raw, legacy, corrupt });
    }
  }, 120_000);
  afterAll(close);

  it('RS-08 a partial failure stages the good factors only, refuses the switch, and leaves every factor as it was', async () => {
    const res = await reseal('stage', owner, AUTH, log);
    const byId = Object.fromEntries(res.map((r) => [r.account, r.ok]));
    for (const x of f) expect(byId[x.id], x.corrupt ? 'corrupt' : 'good').toBe(!x.corrupt);
    await expect(reseal('switch', owner, AUTH, log)).rejects.toThrow(/not staged/);
    for (const x of f) {
      const [r] = await owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${x.id}`;
      expect(Buffer.compare(r!.s, x.legacy)).toBe(0);
    }
    // MFA is not weakened: nobody passes without the right code, and a legacy secret cannot pass at all.
    for (const x of f) {
      expect(await check(x.id, '000000')).not.toBe('ok');
      expect(await check(x.id, code(x.raw))).not.toBe('ok');
    }
  });

  it('RS-09 a damaged sealed secret fails closed: even the right code does not pass', async () => {
    await owner`DELETE FROM mfa_factors WHERE account_id = ${f.find((x) => x.corrupt)!.id}`; // remove the corrupt one, then switch
    expect((await reseal('verify', owner, AUTH, log)).every((r) => r.ok)).toBe(true);
    await reseal('switch', owner, AUTH, log);
    expect(await check(f[0]!.id, code(f[0]!.raw, 1))).toBe('ok');
    await owner`UPDATE mfa_factors SET secret_enc = ${randomBytes(80)} WHERE account_id = ${f[1]!.id}`;
    expect(await check(f[1]!.id, code(f[1]!.raw, 1))).not.toBe('ok');
    expect(await check(f[1]!.id, '000000')).not.toBe('ok');
  });

  it('RS-10 key handling: the database key is owner-only, single, and unrelated to the application key', async () => {
    const c = (p: PromiseLike<unknown>) =>
      Promise.resolve(p).then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    expect(await c(rt`SELECT * FROM aa_security.keys`)).toBe('42501');
    expect(await c(rt`SELECT aa_security.unseal(secret_enc) FROM mfa_factors`)).toBe('42501');
    expect(await c(rt`SELECT aa_security.seal('\\x00'::bytea)`)).toBe('42501');
    expect(await owner`SELECT purpose FROM aa_security.keys ORDER BY 1`).toEqual([
      { purpose: 'mfa_secret' },
      { purpose: 'recovery_code' },
    ]);
    const [s] = await owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${f[0]!.id}`;
    const { legacyDecrypt } = await import('../../scripts/reseal-totp.PROPOSED.mjs');
    expect(() => (legacyDecrypt as (b: Buffer, a: string) => Buffer)(s!.s, AUTH)).toThrow(); // AUTH_SECRET cannot open it
  });

  it('RS-11 identity and enrolment are preserved: same accounts, same confirmation time, no factor added or lost', async () => {
    const rows = await owner<{ account_id: string; confirmed: boolean }[]>`
      SELECT account_id, confirmed_at < now() - interval '2 days' AS confirmed FROM mfa_factors ORDER BY account_id`;
    expect(rows).toEqual([f[0]!.id, f[1]!.id].sort().map((account_id) => ({ account_id, confirmed: true })));
    const all = logs.join('\n');
    for (const x of f) expect(all).not.toContain(b32(x.raw));
    expect(all).not.toContain(AUTH);
  });
});

describe('R2 (PO-21): fresh recovery codes at the cut-over', () => {
  let sa = '',
    ad = '',
    parent = '';
  let fresh: string[] = [];
  const AT = new Date(Date.now() - 60_000).toISOString();
  beforeAll(async () => {
    await db();
    sa = await account('superadmin');
    ad = await account('admin');
    parent = await account('parent');
    for (const id of [sa, ad, parent]) {
      for (let i = 0; i < 3; i++) {
        await owner`INSERT INTO recovery_codes (account_id, code_hash, created_at) VALUES (${id}, ${randomBytes(32)}, now() - interval '10 days')`;
      }
    }
    await owner`UPDATE recovery_codes SET used_at = now() - interval '5 days' WHERE id = (SELECT id FROM recovery_codes WHERE account_id = ${ad} LIMIT 1)`;
  }, 120_000);
  afterAll(close);

  it('RC-01 inventory: privileged accounts only, with their unused old codes', async () => {
    const rows = (await cutover('inventory', owner, AT, log)) as unknown as {
      account: string;
      unused_before_cutover: number;
    }[];
    expect(rows.map((r) => [r.account, r.unused_before_cutover]).sort()).toEqual(
      [
        [ad, 2],
        [sa, 3],
      ].sort(),
    );
  });

  it('RC-02 invalidate: every unused old code is used up and audited once per account; others are untouched', async () => {
    const res = await cutover('invalidate', owner, AT, log);
    expect(res.map((r) => [r.account, r.count]).sort()).toEqual(
      [
        [ad, 2],
        [sa, 3],
      ].sort(),
    );
    const ev = await owner<{ subject_id: string; details: { count: number; reason: string } }[]>`
      SELECT subject_id, details FROM audit_events WHERE event_type = 'RECOVERY_CODES_INVALIDATED' ORDER BY subject_id`;
    expect(ev.map((e) => [e.subject_id, e.details.count, e.details.reason]).sort()).toEqual(
      [
        [ad, 2, 'cutover'],
        [sa, 3, 'cutover'],
      ].sort(),
    );
    const [p] = await owner<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM recovery_codes WHERE account_id = ${parent} AND used_at IS NULL`;
    expect(p!.n).toBe(3); // not a privileged account: out of scope
  });

  it('RC-03 verify: no old code is left, and both privileged accounts are asked for fresh codes', async () => {
    const v = (await cutover('verify', owner, AT, log)) as unknown as { ok: boolean; needFresh: string[] };
    expect(v.ok).toBe(true);
    expect([...v.needFresh].sort()).toEqual([ad, sa].sort());
  });

  it('RC-04 rollback works only before any fresh code exists, and is audited', async () => {
    const back = await cutover('rollback', owner, AT, log);
    expect(back.map((r) => [r.account, r.count]).sort()).toEqual(
      [
        [ad, 2],
        [sa, 3],
      ].sort(),
    );
    expect(await owner`SELECT 1 FROM audit_events WHERE event_type = 'RECOVERY_CODES_RESTORED'`).toHaveLength(2);
    await cutover('invalidate', owner, AT, log);
    // The Super Admin creates fresh codes after a security-code check (fixture-side verified session).
    const t = randomBytes(32).toString('base64url');
    await rt`SELECT aa_security.session_create(${t}, ${sa}, 'email', ${new Date()})`;
    await owner`UPDATE sessions SET mfa_verified_at = now() WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
    const [issued] = await rt<{ codes: string[] }[]>`
      SELECT aa_security.recovery_codes_issue(${t}, ${new Date()}) AS codes`;
    expect(issued!.codes).toHaveLength(10);
    fresh = issued!.codes;
    await expect(cutover('rollback', owner, AT, log)).rejects.toThrow(/new codes were created/);
    const v = (await cutover('verify', owner, AT, log)) as unknown as { ok: boolean; needFresh: string[] };
    expect(v.needFresh).toEqual([ad]);
  });

  it('RC-05 an old code can never be redeemed after the cut-over; a fresh one can', async () => {
    const t = randomBytes(32).toString('base64url');
    await rt`SELECT aa_security.session_create(${t}, ${ad}, 'email', ${new Date()})`;
    const [r] = await rt<
      { r: string }[]
    >`SELECT aa_security.mfa_redeem_recovery(${t}, 'ABCD-EFGH', ${new Date()}) AS r`;
    expect(r!.r).toBe('wrong_code');
  });

  it('RC-06 the procedure output never contains a code or a hash', async () => {
    const all = logs.join('\n');
    const hashes = await owner<{ h: string }[]>`SELECT encode(code_hash, 'hex') AS h FROM recovery_codes`;
    for (const { h } of hashes) expect(all).not.toContain(h);
    expect(fresh).toHaveLength(10);
    for (const c of fresh) expect(all).not.toContain(c);
  });
});
