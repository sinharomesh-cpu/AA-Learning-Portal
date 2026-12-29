import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * R-3 Admin MFA enrolment window (PO-22, approved 29 Dec 2026; migration 0043, provisional number, not executed
 * anywhere but throw-away databases). Every call is made directly as aa_runtime, as a compromised runtime
 * credential would. Times are moved fixture-side (owner) so that p_now stays the real clock.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$ZmFrZWhhc2hmb3J0ZXN0c29ubHk'; // pragma: allowlist secret (fake hash)
let owner: Pg, rt: Pg, admin: Pg, dbName: string;
const NOW = () => new Date();
const tok = () => randomBytes(32).toString('base64url');
const one = async <T>(p: PromiseLike<T[]>) => (await p)[0]!;
const code = (p: PromiseLike<unknown>) =>
  Promise.resolve(p).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? 'error',
  );
function totp(secret: Buffer, offset = 0): string {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[19]! & 15;
  return String((((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000).padStart(
    6,
    '0',
  );
}
async function session(account: string) {
  const t = tok();
  await rt`SELECT aa_security.session_create(${t}, ${account}, 'email', ${NOW()})`;
  return t;
}
const ageSession = (t: string, minutes: number) =>
  owner`UPDATE sessions SET created_at = now() - make_interval(mins => ${minutes}) WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
const start = async (t: string) =>
  (await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_enrol_start(${t}, ${NOW()}) AS s`)).s;
const state = async (t: string) =>
  (await one(rt<{ s: string }[]>`SELECT aa_security.mfa_enrol_state(${t}, ${NOW()}) AS s`)).s;
const confirm = async (t: string, c: string) =>
  (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t}, ${c}, true, ${NOW()}) AS r`)).r;
const events = (id: string, type: string) =>
  owner<
    { details: Record<string, string> }[]
  >`SELECT details FROM audit_events WHERE subject_id = ${id} AND event_type = ${type} ORDER BY id`;
const win = (id: string) => owner<{ reason: string; used: boolean; hours: number }[]>`
  SELECT reason, used_at IS NOT NULL AS used, round(extract(epoch FROM expires_at - opened_at) / 3600)::int AS hours
  FROM aa_security.enrolment_windows WHERE account_id = ${id}`;

let superId: string, superTok: string;
/** An Admin created by the Super Admin who sets a password through the set-up link (the real first step). */
async function newAdmin() {
  const id = (
    await one(
      rt<
        { id: string }[]
      >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`a-${randomBytes(3).toString('hex')}@example.com`}, 'A', '{audit_log}', ${NOW()}) AS id`,
    )
  ).id;
  await rt`SELECT aa_security.account_set_password(${id}, ${HASH}, 'set_password', ${NOW()})`;
  return id;
}

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_r3_${randomBytes(4).toString('hex')}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName);
  await owner`UPDATE aa_security.settings SET value = interval '5 minutes' WHERE key = 'clock_tolerance'`;
  await owner.unsafe(await readFile('db/drafts/dbrole2_grants.PROPOSED.sql', 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
  superId = (
    await one(rt<{ id: string }[]>`SELECT aa_security.owner_bootstrap('o@example.com', 'O', 'UTC', ${NOW()}) AS id`)
  ).id;
  await rt`SELECT aa_security.account_set_password(${superId}, ${HASH}, 'set_password', ${NOW()})`;
  superTok = await session(superId);
  const s = await start(superTok);
  expect(await confirm(superTok, totp(s!))).toBe('ok');
}, 120_000);
afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

describe('R-3 positive', () => {
  it('R3-01 setting the first password through the set-up link opens a 24-hour window, audited', async () => {
    const a = await newAdmin();
    expect(await win(a)).toEqual([{ reason: 'password_set', used: false, hours: 24 }]);
    expect((await events(a, 'MFA_ENROL_WINDOW_OPENED'))[0]!.details).toMatchObject({ reason: 'password_set' });
  });

  it('R3-02 enrolment right after a password sign-in works, and closes the window (single use)', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await state(t)).toBe('open');
    const s = await start(t);
    expect(await confirm(t, totp(s!))).toBe('ok');
    expect(await win(a)).toEqual([{ reason: 'password_set', used: true, hours: 24 }]);
    expect(await state(t)).toBe('enrolled');
    expect(await start(await session(a))).toBeNull(); // never replaced through ordinary enrolment
  });

  it('R3-03 the Super Admin (with a code) reopens: sessions revoked, unconfirmed secret removed, new window', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await start(t)).not.toBeNull(); // an unconfirmed secret exists
    await owner`UPDATE aa_security.enrolment_windows SET opened_at = now() - interval '30 hours', expires_at = now() - interval '6 hours' WHERE account_id = ${a}`;
    expect(await state(t)).toBe('expired');
    await rt`SELECT aa_security.superadmin_reopen_enrolment(${superTok}, ${a}, ${NOW()})`;
    expect(await rt`SELECT * FROM aa_security.session_lookup(${t}, ${NOW()})`).toHaveLength(0);
    expect(await owner`SELECT 1 FROM mfa_factors WHERE account_id = ${a}`).toHaveLength(0);
    expect(await win(a)).toEqual([{ reason: 'superadmin_reopen', used: false, hours: 24 }]);
    expect((await events(a, 'MFA_ENROL_WINDOW_OPENED')).at(-1)!.details).toMatchObject({ reason: 'superadmin_reopen' });
    const t2 = await session(a);
    const s = await start(t2);
    expect(await confirm(t2, totp(s!))).toBe('ok');
  });

  it('R3-04 own reset (verified owner): a new window opens and set-up works straight away (PO-32 proposal)', async () => {
    const a = await newAdmin();
    const t = await session(a);
    const s = await start(t);
    expect(await confirm(t, totp(s!))).toBe('ok');
    await ageSession(t, 40); // a long-running session: the reset itself is the fresh, verified step
    await rt`SELECT aa_security.mfa_reset_own(${t}, ${NOW()})`;
    expect(await state(t)).toBe('open');
    const s2 = await start(t);
    expect(await confirm(t, totp(s2!, 1))).toBe('ok');
  });
});

describe('R-3 negative', () => {
  it('R3-N01 a password reset never opens a window; a parent never gets one', async () => {
    const a = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`r-${randomBytes(3).toString('hex')}@example.com`}, 'R', '{audit_log}', ${NOW()}) AS id`,
      )
    ).id;
    await rt`SELECT aa_security.account_set_password(${a}, ${HASH}, 'password_reset', ${NOW()})`;
    expect(await win(a)).toEqual([]);
    const t = await session(a);
    expect(await state(t)).toBe('no_window');
    expect(await start(t)).toBeNull();
    expect((await events(a, 'MFA_ENROL_REFUSED'))[0]!.details).toEqual({ reason: 'no_window' });
    const [p] = await owner<
      { id: string }[]
    >`INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${randomBytes(3).toString('hex')}@example.com`}, 'P') RETURNING id`;
    await rt`SELECT aa_security.account_set_password(${p!.id}, ${HASH}, 'set_password', ${NOW()})`;
    expect(await win(p!.id)).toEqual([]);
  });

  it('R3-N02 not a fresh sign-in (16 minutes old): refused, no secret shown, audited', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await start(t)).not.toBeNull();
    await ageSession(t, 16);
    expect(await state(t)).toBe('not_fresh');
    expect(await start(t)).toBeNull();
    expect(
      (await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_pending_secret(${t}, ${NOW()}) AS s`)).s,
    ).toBeNull();
    expect((await events(a, 'MFA_ENROL_REFUSED')).at(-1)!.details).toEqual({ reason: 'not_fresh' });
  });

  it('R3-N03 an expired window refuses even the right code for a secret started in time', async () => {
    const a = await newAdmin();
    const t = await session(a);
    const s = await start(t);
    await owner`UPDATE aa_security.enrolment_windows SET opened_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE account_id = ${a}`;
    expect(await confirm(t, totp(s!))).toBe('window_closed');
    expect(await owner`SELECT 1 FROM mfa_factors WHERE account_id = ${a} AND confirmed_at IS NOT NULL`).toHaveLength(0);
    expect((await events(a, 'MFA_ENROL_REFUSED')).at(-1)!.details).toEqual({ reason: 'expired' });
  });

  it('R3-N04 a used window cannot be used again; a confirmed factor cannot be replaced, not even by reopening', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await confirm(t, totp((await start(t))!))).toBe('ok');
    expect(await code(rt`SELECT aa_security.superadmin_reopen_enrolment(${superTok}, ${a}, ${NOW()})`)).toBe('42501');
    const before = await owner`SELECT secret_enc FROM mfa_factors WHERE account_id = ${a}`;
    expect(await start(await session(a))).toBeNull();
    expect(await owner`SELECT secret_enc FROM mfa_factors WHERE account_id = ${a}`).toEqual(before);
  });

  it('R3-N05 only the Super Admin with a code can reopen; not an Admin, not without a code, not for another role', async () => {
    const a = await newAdmin();
    const other = await newAdmin();
    const ot = await session(other);
    expect(await confirm(ot, totp((await start(ot))!))).toBe('ok'); // an enrolled, verified Admin
    expect(await code(rt`SELECT aa_security.superadmin_reopen_enrolment(${ot}, ${a}, ${NOW()})`)).toBe('42501');
    const noCode = await session(superId);
    expect(await code(rt`SELECT aa_security.superadmin_reopen_enrolment(${noCode}, ${a}, ${NOW()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.superadmin_reopen_enrolment(${superTok}, ${superId}, ${NOW()})`)).toBe(
      '42501',
    );
  });

  it('R3-N06 the runtime cannot touch the window table or the window helpers', async () => {
    for (const q of [
      'SELECT * FROM aa_security.enrolment_windows',
      `INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_at, expires_at) VALUES ('${superId}', 'password_set', now(), now() + interval '1 day')`,
      `UPDATE aa_security.enrolment_windows SET expires_at = now() + interval '10 years'`,
      `SELECT aa_security.window_open('${superId}', 'password_set', NULL, now())`,
      `SELECT aa_security.enrol_gate('${superId}', '\\x00'::bytea, now())`,
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
  });

  it('R3-N07 the own-reset freshness lasts 15 minutes only', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await confirm(t, totp((await start(t))!))).toBe('ok');
    await ageSession(t, 40);
    await rt`SELECT aa_security.mfa_reset_own(${t}, ${NOW()})`;
    await owner`UPDATE aa_security.enrolment_windows SET opened_at = now() - interval '16 minutes' WHERE account_id = ${a}`;
    expect(await state(t)).toBe('not_fresh');
  });
});
