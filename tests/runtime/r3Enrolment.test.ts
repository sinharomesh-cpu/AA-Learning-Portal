import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * R-3 Admin MFA enrolment window (PO-22, approved 29 Dec 2026), own reset (PO-32), no window at migration (PO-33)
 * and Super Admin-assisted replacement of a lost factor (PO-30), approved 30 Dec 2026. Migration 0043, provisional
 * number, not executed anywhere but throw-away databases. Every call is made directly as aa_runtime, as a compromised runtime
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
const winMinutes = async (id: string) =>
  (
    await one(owner<{ m: number }[]>`
      SELECT round(extract(epoch FROM expires_at - opened_at) / 60)::int AS m FROM aa_security.enrolment_windows WHERE account_id = ${id}`)
  ).m;
let superSecret: Buffer;
/** A fresh code from the Super Admin's own app (fixture side: the replay marker is cleared so tests can repeat). */
async function superCode() {
  await owner`UPDATE mfa_factors SET last_time_step = NULL WHERE account_id = ${superId}`;
  return totp(superSecret);
}
const REASON = 'Lost phone and printed codes; identity confirmed on a video call';
const replace = async (
  t: string,
  adminId: string,
  c: string,
  method: string | null = 'video_call',
  ref: string | null = 'TICKET-1042',
  reason: string | null = REASON,
) =>
  (
    await one(
      rt<
        { r: string }[]
      >`SELECT aa_security.superadmin_replace_lost_factor(${t}, ${adminId}, ${c}, ${method}, ${ref}, ${reason}, ${NOW()}) AS r`,
    )
  ).r;
/** An enrolled Admin with recovery codes and two live sessions. */
async function enrolledAdmin() {
  const a = await newAdmin();
  const t = await session(a);
  expect(await confirm(t, totp((await start(t))!))).toBe('ok');
  const codes = (await one(rt<{ c: string[] }[]>`SELECT aa_security.recovery_codes_issue(${t}, ${NOW()}) AS c`)).c;
  const t2 = await session(a);
  return { a, t, t2, codes };
}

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
  superSecret = (await start(superTok))!;
  expect(await confirm(superTok, totp(superSecret))).toBe('ok');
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

  it('R3-04 own reset (verified owner, PO-32): a 15-minute window opens and set-up works straight away', async () => {
    const a = await newAdmin();
    const t = await session(a);
    const s = await start(t);
    expect(await confirm(t, totp(s!))).toBe('ok');
    await ageSession(t, 40); // a long-running session: the reset itself is the fresh, verified step
    await rt`SELECT aa_security.mfa_reset_own(${t}, ${NOW()})`;
    expect(await winMinutes(a)).toBe(15); // PO-32: 15 minutes from the verified reset
    expect(await events(a, 'MFA_RESET')).toHaveLength(1);
    expect((await events(a, 'MFA_ENROL_WINDOW_OPENED')).at(-1)!.details).toMatchObject({ reason: 'own_reset' });
    expect(await state(t)).toBe('open');
    const s2 = await start(t);
    expect(await confirm(t, totp(s2!, 1))).toBe('ok');
    expect(await win(a)).toMatchObject([{ reason: 'own_reset', used: true }]); // single use
    expect(await state(t)).toBe('enrolled');
    expect(await events(a, 'MFA_ENROLLED')).toHaveLength(2);
  });

  it('R3-05 PO-30: the Super Admin replaces a lost factor; every control is applied in one step', async () => {
    const { a, t, t2, codes } = await enrolledAdmin();
    expect(await replace(superTok, a, await superCode())).toBe('ok');
    expect(await owner`SELECT 1 FROM mfa_factors WHERE account_id = ${a}`).toHaveLength(0); // factor removed
    for (const x of [t, t2]) expect(await rt`SELECT * FROM aa_security.session_lookup(${x}, ${NOW()})`).toHaveLength(0);
    expect(await owner`SELECT 1 FROM recovery_codes WHERE account_id = ${a} AND used_at IS NULL`).toHaveLength(0);
    const [ev] = await events(a, 'MFA_FACTOR_REPLACED');
    expect(ev!.details).toMatchObject({
      method: 'video_call',
      reference: 'TICKET-1042',
      reason: REASON,
      recoveryCodesInvalidated: codes.length,
      sessionsRevoked: 2,
      notified: true,
    });
    const [mail] = await owner<{ template: string; to_address: string }[]>`
      SELECT template, to_address FROM email_outbox WHERE dedupe_key LIKE ${`mfa-replaced:${a}:%`}`;
    expect(mail!.template).toBe('admin_security_code_replaced');
    expect(mail!.to_address).toMatch(/@example\.com$/);
    expect(await win(a)).toEqual([{ reason: 'superadmin_replace', used: false, hours: 24 }]);
    // The Admin still needs a fresh password sign-in to set up the new app; old codes stay dead.
    const fresh = await session(a);
    const s = await start(fresh);
    expect(await confirm(fresh, totp(s!))).toBe('ok');
    const used = await one(
      rt<{ r: string }[]>`SELECT aa_security.mfa_redeem_recovery(${await session(a)}, ${codes[0]!}, ${NOW()}) AS r`,
    );
    expect(used.r).not.toBe('ok');
  });

  it('R3-06 PO-33: applying 0043 opens no window for existing Admins; the Super Admin reopens each one deliberately', async () => {
    const name = `aa_r3m_${randomBytes(4).toString('hex')}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const u = new URL(inject('databaseUrl'));
    u.pathname = `/${name}`;
    const o = pg(u.toString(), { max: 1, onnotice: () => {} });
    try {
      const all = await readFile('db/migrations/0043_r3_admin_enrolment_window.sql', 'utf8');
      // Migrate up to 0042, create two Admins without a confirmed factor (and a pending secret), then apply 0043.
      await migrate(o, { dir: await before0043() });
      const ids = await o<{ id: string }[]>`
        INSERT INTO accounts (role, status, email, display_name) VALUES
          ('admin', 'active', 'm1@example.com', 'M1'), ('admin', 'active', 'm2@example.com', 'M2') RETURNING id`;
      await o.begin((tx) => tx.unsafe(all));
      expect(await o`SELECT 1 FROM aa_security.enrolment_windows`).toHaveLength(0);
      expect(await o`SELECT 1 FROM audit_events WHERE event_type = 'MFA_ENROL_WINDOW_OPENED'`).toHaveLength(0);
      for (const { id } of ids) {
        expect(await o`SELECT aa_security.enrol_gate(${id}, ${Buffer.alloc(1)}, now()) AS g`).toEqual([
          { g: 'no_window' },
        ]);
      }
    } finally {
      await o.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    // In the main database: reopening one Admin opens a window for that account only.
    const a = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`e-${randomBytes(3).toString('hex')}@example.com`}, 'E', '{audit_log}', ${NOW()}) AS id`,
      )
    ).id;
    const b = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`f-${randomBytes(3).toString('hex')}@example.com`}, 'F', '{audit_log}', ${NOW()}) AS id`,
      )
    ).id;
    await rt`SELECT aa_security.superadmin_reopen_enrolment(${superTok}, ${a}, ${NOW()})`;
    expect(await win(a)).toMatchObject([{ reason: 'superadmin_reopen' }]);
    expect(await win(b)).toEqual([]);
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
    await owner`UPDATE aa_security.enrolment_windows SET opened_at = now() - interval '16 minutes', expires_at = now() - interval '1 minute' WHERE account_id = ${a}`;
    expect(await state(t)).toBe('expired'); // PO-32: the window itself ends 15 minutes after the reset
    expect(await start(t)).toBeNull();
    await owner`UPDATE aa_security.enrolment_windows SET expires_at = now() + interval '1 minute' WHERE account_id = ${a}`;
    expect(await state(t)).toBe('not_fresh'); // and freshness is checked on its own as well
  });

  it('R3-N08 PO-32: an own-reset window serves only the session that made the reset, or a fresh password sign-in', async () => {
    const a = await newAdmin();
    const t = await session(a);
    expect(await confirm(t, totp((await start(t))!))).toBe('ok');
    await ageSession(t, 40);
    const older = await session(a); // another of the owner's sessions, e.g. another device
    await ageSession(older, 30);
    await rt`SELECT aa_security.mfa_reset_own(${t}, ${NOW()})`;
    expect(await state(older)).toBe('not_fresh');
    expect(await start(older)).toBeNull();
    const late = await session(a); // a new password sign-in is fresh
    expect(await state(late)).toBe('open');
    const s = await start(t);
    expect(await confirm(t, totp(s!, 1))).toBe('ok');
    expect(await state(late)).toBe('enrolled');
    expect(await start(late)).toBeNull(); // used: never again
    expect((await events(a, 'MFA_ENROL_REFUSED')).at(-1)!.details).toEqual({ reason: 'not_fresh' });
  });

  it('R3-N09 PO-30: only the Super Admin with MFA can replace; an Admin, an unverified session or a hash is refused', async () => {
    const { a } = await enrolledAdmin();
    const other = await enrolledAdmin();
    const c = await superCode();
    expect(await code(replace(other.t, a, c))).toBe('42501');
    expect(await code(replace(await session(superId), a, c))).toBe('42501'); // no MFA in this session
    const hash = (await one(owner<{ h: string }[]>`SELECT encode(sha256(convert_to(${superTok}, 'UTF8')), 'hex') AS h`))
      .h;
    expect(await code(replace(hash, a, c))).toBe('42501');
    expect(await owner`SELECT 1 FROM mfa_factors WHERE account_id = ${a} AND confirmed_at IS NOT NULL`).toHaveLength(1);
  });

  it('R3-N10 PO-30: every missing control is refused, audited, and changes nothing', async () => {
    const { a, t } = await enrolledAdmin();
    const cases: Array<[string, () => Promise<string>]> = [
      ['code_wrong', async () => replace(superTok, a, '000000')],
      ['verification_missing', async () => replace(superTok, a, await superCode(), null)],
      ['verification_missing', async () => replace(superTok, a, await superCode(), 'email')], // not out of band
      ['verification_missing', async () => replace(superTok, a, await superCode(), 'video_call', '  ')],
      ['reason_missing', async () => replace(superTok, a, await superCode(), 'video_call', 'TICKET-9', 'lost')],
      ['not_eligible', async () => replace(superTok, superId, await superCode())], // never the Super Admin
    ];
    for (const [why, run] of cases) expect(await run(), why).toBe(why);
    const refused = await owner<{ d: { reason: string } }[]>`
      SELECT details AS d FROM audit_events WHERE event_type = 'MFA_FACTOR_REPLACE_REFUSED' AND subject_id IN (${a}, ${superId})`;
    expect(refused.map((r) => r.d.reason).sort()).toEqual(cases.map(([w]) => w).sort());
    expect(await owner`SELECT 1 FROM mfa_factors WHERE account_id = ${a} AND confirmed_at IS NOT NULL`).toHaveLength(1);
    expect(await rt`SELECT * FROM aa_security.session_lookup(${t}, ${NOW()})`).toHaveLength(1);
    expect(await events(a, 'MFA_FACTOR_REPLACED')).toHaveLength(0);
  });

  it('R3-N11 PO-30: no repeated replacement within 7 days; an unenrolled Admin uses reopen instead', async () => {
    const { a } = await enrolledAdmin();
    expect(await replace(superTok, a, await superCode())).toBe('ok');
    const t = await session(a);
    expect(await confirm(t, totp((await start(t))!))).toBe('ok'); // enrolled again
    expect(await replace(superTok, a, await superCode())).toBe('replaced_recently');
    const fresh = await newAdmin(); // no confirmed factor
    expect(await replace(superTok, fresh, await superCode())).toBe('no_confirmed_factor');
  });

  it('R3-N12 PO-30: the runtime cannot call the step-up helper or remove a factor directly', async () => {
    for (const q of [
      `SELECT aa_security.stepup_code('${superId}', '\\x00'::bytea, '123456', now())`,
      `DELETE FROM mfa_factors`,
      `UPDATE recovery_codes SET used_at = now()`,
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
  });
});

/** A copy of db/migrations without 0043 and later (for R3-06). */
async function before0043() {
  const { mkdtemp, readdir, copyFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'aa-r3m-'));
  for (const f of await readdir('db/migrations')) {
    if (f < '0043_') await copyFile(path.join('db/migrations', f), path.join(dir, f));
  }
  return dir;
}
