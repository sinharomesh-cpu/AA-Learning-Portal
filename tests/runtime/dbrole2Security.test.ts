import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * DB-ROLE-2 rev 2 (migration 0042, provisional number): protected functions for the sensitive tables, with
 * the narrowed runtime grants (db/drafts/dbrole2_grants.PROPOSED.sql) and the lock-only triggers
 * (db/drafts/dbrole2c_lock_only.PROPOSED.sql). Own throw-away database; every statement under test runs on a
 * real aa_runtime login. Negative tests (N) prove direct writes and privileged calls fail; positive tests (P)
 * prove the operations the application needs still work.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

const GRANTS = 'db/drafts/dbrole2_grants.PROPOSED.sql';
const LOCK_ONLY = 'db/drafts/dbrole2c_lock_only.PROPOSED.sql';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$ZmFrZWhhc2hmb3J0ZXN0c29ubHk'; // pragma: allowlist secret (fake hash)

let owner: Pg;
let rt: Pg;
let admin: Pg;
let dbName: string;
const NOW = () => new Date();
const tok = () => randomBytes(32).toString('base64url');
const uniq = () => randomBytes(4).toString('hex');

/** RFC 6238 code for a time step (SHA-1, 6 digits, 30 s), as the authenticator app computes it. */
function totp(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[19]! & 15;
  const n = ((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}
const step = () => Math.floor(Date.now() / 30_000);

const code = async (p: PromiseLike<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const one = async <T>(p: PromiseLike<T[]>) => (await p)[0]!;

async function session(account: string): Promise<string> {
  const t = tok();
  const { role } = await one(owner<{ role: string }[]>`SELECT role FROM accounts WHERE id = ${account}`);
  await rt`SELECT aa_security.session_create(${t}, ${account}, ${role === 'student' ? 'child' : 'email'}, ${NOW()})`;
  return t;
}
/** Fixture-side: a session that passed the security code now (for tier P tests). */
async function verified(account: string): Promise<string> {
  const t = await session(account);
  await owner`UPDATE sessions SET mfa_verified_at = now() WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
  return t;
}
async function enrol(account: string) {
  // R-3 (0043): set-up needs an open window; these accounts never used a set-up link, so open one fixture-side.
  await owner`INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_at, expires_at)
              VALUES (${account}, 'password_set', now(), now() + interval '24 hours') ON CONFLICT (account_id) DO NOTHING`;
  const t = await session(account);
  const { s } = await one(rt<{ s: Buffer }[]>`SELECT aa_security.mfa_enrol_start(${t}, ${NOW()}) AS s`);
  const { r } = await one(
    rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t}, ${totp(s, step())}, true, ${NOW()}) AS r`,
  );
  expect(r).toBe('ok');
  return { secret: s, token: t };
}

let superId: string;
let superTok: string;
let superSecret: Buffer;

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_dbrole2_${uniq()}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName); // F-2 coverage run (AA_RUNTIME_F2=on)
  // Production tolerance (5 minutes) for this database: the tests here use the real clock.
  await owner`UPDATE aa_security.settings SET value = interval '5 minutes' WHERE key = 'clock_tolerance'`;
  await owner.unsafe(await readFile(GRANTS, 'utf8'));
  await owner.unsafe(await readFile(LOCK_ONLY, 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
  ({ id: superId } = await one(
    rt<
      { id: string }[]
    >`SELECT aa_security.owner_bootstrap('owner@example.com', 'Owner', 'Asia/Kolkata', ${NOW()}) AS id`,
  ));
  ({ secret: superSecret, token: superTok } = await enrol(superId));
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

async function family() {
  const { id: parent } = await one(owner<{ id: string }[]>`
    INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${uniq()}@example.com`}, 'Parent')
    RETURNING id`);
  const { id: child } = await one(rt<{ id: string }[]>`
    SELECT aa_security.parent_create_child(${parent}, ${`kid${uniq()}-1234`}, 'Child', ${HASH}, 'Asia/Kolkata', ${NOW()}) AS id`);
  return { parent, child };
}
async function adminWith(permissions: string[]) {
  const { id } = await one(rt<{ id: string }[]>`
    SELECT aa_security.superadmin_create_admin(${superTok}, ${`a-${uniq()}@example.com`}, 'Admin', ${permissions}, ${NOW()}) AS id`);
  const { token, secret } = await enrol(id);
  return { id, token, secret };
}

describe('DB-ROLE-2 negative: a compromised runtime credential cannot escalate (N)', () => {
  it('N01 promote to Super Admin or Admin, or create any account, directly: refused', async () => {
    const { parent } = await family();
    expect(await code(rt`UPDATE accounts SET role = 'superadmin' WHERE id = ${parent}`)).toBe('42501');
    expect(await code(rt`UPDATE accounts SET role = 'admin' WHERE id = ${parent}`)).toBe('42501');
    for (const role of ['admin', 'parent']) {
      expect(
        await code(
          rt.unsafe(
            `INSERT INTO accounts (role, status, email, display_name) VALUES ('${role}', 'active', 'x${uniq()}@example.com', 'X')`,
          ),
        ),
      ).toBe('42501');
    }
  });

  it('N02 status, password, credential version, email, verification, username: refused directly', async () => {
    const { parent } = await family();
    for (const set of [
      "status = 'active'",
      "status_reason = 'x'",
      "password_hash = 'x'",
      'credential_version = credential_version + 1',
      "email = 'z@example.com'",
      'email_verified_at = now()',
      "username = 'abc-def-1234'",
    ]) {
      expect(await code(rt.unsafe(`UPDATE accounts SET ${set} WHERE id = $1`, [parent])), set).toBe('42501');
    }
    expect(await code(rt`DELETE FROM accounts WHERE id = ${parent}`)).toBe('42501');
  });

  it('N03 Admin permissions: no direct INSERT, UPDATE or DELETE', async () => {
    const a = await adminWith(['audit_log']);
    expect(await code(rt`UPDATE admin_permissions SET permissions = '{accounts}' WHERE account_id = ${a.id}`)).toBe(
      '42501',
    );
    expect(await code(rt`DELETE FROM admin_permissions WHERE account_id = ${a.id}`)).toBe('42501');
    expect(
      await code(rt`INSERT INTO admin_permissions (account_id, permissions) VALUES (${superId}, '{accounts}')`),
    ).toBe('42501');
  });

  it('N04 sessions: no direct write, no MFA flag, no hash readable', async () => {
    const { parent } = await family();
    for (const q of [
      'UPDATE sessions SET mfa_verified_at = now()',
      'UPDATE sessions SET revoked_at = NULL',
      'SELECT id_hash FROM sessions LIMIT 1',
      'SELECT * FROM sessions LIMIT 1',
      'DELETE FROM sessions',
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
    expect(
      await code(rt`INSERT INTO sessions (id_hash, account_id, credential_version, idle_expires_at, absolute_expires_at, mfa_verified_at)
                    VALUES (${randomBytes(32)}, ${parent}, 1, now() + interval '1 hour', now() + interval '2 hours', now())`),
    ).toBe('42501');
    expect(await code(rt`SELECT account_id, created_at FROM sessions LIMIT 1`)).toBe('ok'); // admin.ts last sign-in
  });

  it('N05 MFA factors and recovery codes: secrets and hashes unreadable, no direct write', async () => {
    for (const q of [
      'SELECT secret_enc FROM mfa_factors',
      'UPDATE mfa_factors SET confirmed_at = now()',
      'DELETE FROM mfa_factors',
      'SELECT code_hash FROM recovery_codes',
      'UPDATE recovery_codes SET used_at = NULL',
      'DELETE FROM recovery_codes',
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
    expect(
      await code(rt`INSERT INTO mfa_factors (account_id, secret_enc) VALUES (${superId}, ${randomBytes(40)})`),
    ).toBe('42501');
    expect(await code(rt`SELECT account_id, confirmed_at FROM mfa_factors`)).toBe('ok');
    expect(await code(rt`SELECT count(*) FROM recovery_codes WHERE used_at IS NULL`)).toBe('ok');
  });

  it('N06 platform settings: no direct write', async () => {
    expect(await code(rt`INSERT INTO platform_settings (key, value) VALUES ('pricing_model_v2', 1)`)).toBe('42501');
    expect(await code(rt`UPDATE platform_settings SET value = 1`)).toBe('42501');
    expect(await code(rt`DELETE FROM platform_settings`)).toBe('42501');
  });

  it('N07 guardian links: no insert; a revoked link cannot be re-activated; locking still works', async () => {
    const { parent, child } = await family();
    const { id: other } = await one(owner<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`o-${uniq()}@example.com`}, 'O') RETURNING id`);
    expect(await code(rt`INSERT INTO guardian_links (parent_id, student_id) VALUES (${other}, ${child})`)).toBe(
      '42501',
    );
    await owner`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE parent_id = ${parent} AND student_id = ${child}`;
    expect(
      await code(rt`UPDATE guardian_links SET status = 'active', revoked_at = NULL WHERE parent_id = ${parent}`),
    ).toBe('42501');
    expect(await code(rt`UPDATE guardian_links SET status = 'active' WHERE parent_id = ${parent}`)).toBe('42501');
    expect(await code(rt.begin((tx) => tx`SELECT 1 FROM guardian_links WHERE parent_id = ${parent} FOR SHARE`))).toBe(
      'ok',
    );
  });

  it('N08 internal helpers, keys, settings and crypto are out of reach', async () => {
    for (const q of [
      `SELECT aa_security.actor('x', 'superadmin', now())`,
      `SELECT * FROM aa_security.live_session('x', now())`,
      `SELECT aa_security.totp('\\x00'::bytea, 1)`,
      `SELECT aa_security.unseal('\\x00'::bytea)`,
      `SELECT aa_security.seal('\\x00'::bytea)`,
      `SELECT aa_security.key_for('mfa_secret')`,
      `SELECT aa_security.recovery_hash('x')`,
      `SELECT aa_security.at(now())`,
      `SELECT aa_security.mfa_fail('\\x00'::bytea, '${superId}', now())`,
      `SELECT aa_security.guardian_ok('${superId}', '${superId}')`,
      `SELECT * FROM aa_security.keys`,
      `SELECT * FROM aa_security.settings`,
      `SELECT * FROM aa_security.session_policy`,
      `SELECT * FROM aa_security.mfa_failures`,
      `SELECT aa_crypto.gen_random_bytes(4)`,
      `UPDATE aa_security.settings SET value = interval '100 years'`,
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
  });

  it('N09 the session HASH never works in place of the token', async () => {
    const { h } = await one(owner<{ h: string }[]>`
      SELECT encode(id_hash, 'hex') AS h FROM sessions WHERE account_id = ${superId} AND mfa_verified_at IS NOT NULL LIMIT 1`);
    for (const f of [h, `\\x${h}`]) {
      expect(
        await code(rt`SELECT aa_security.superadmin_create_admin(${f}, 'h@example.com', 'H', '{accounts}', ${NOW()})`),
      ).toBe('42501');
    }
  });

  it('N10 tier P refuses: no security code, missing permission, wrong role, revoked, expired', async () => {
    const noMfa = await session(superId);
    expect(
      await code(
        rt`SELECT aa_security.superadmin_create_admin(${noMfa}, 'm@example.com', 'M', '{accounts}', ${NOW()})`,
      ),
    ).toBe('42501');
    const audit = await adminWith(['audit_log']);
    expect(
      await code(rt`SELECT aa_security.admin_create_adult(${audit.token}, 'parent', 'n@example.com', 'N', ${NOW()})`),
    ).toBe('42501');
    expect(await code(rt`SELECT aa_security.admin_approve_teacher(${audit.token}, ${superId}, ${NOW()})`)).toBe(
      '42501',
    );
    expect(
      await code(
        rt`SELECT aa_security.superadmin_set_admin(${audit.token}, ${audit.id}, '{accounts}', true, ${NOW()})`,
      ),
    ).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.superadmin_set_setting(${audit.token}, 'pricing_model_v2', 1, ${NOW()})`),
    ).toBe('42501');
    const { parent } = await family();
    const pt = await verified(parent); // a parent session, even with the flag set, is never tier P
    expect(await code(rt`SELECT aa_security.admin_create_adult(${pt}, 'parent', 'q@example.com', 'Q', ${NOW()})`)).toBe(
      '42501',
    );
    const revoked = await verified(superId);
    await rt`SELECT aa_security.session_revoke(${revoked}, ${NOW()})`;
    expect(await code(rt`SELECT aa_security.superadmin_set_setting(${revoked}, 'pricing_model_v2', 1, ${NOW()})`)).toBe(
      '42501',
    );
    const expired = await verified(superId);
    await owner`UPDATE sessions SET absolute_expires_at = now() - interval '1 second', idle_expires_at = now() - interval '1 second'
                WHERE id_hash = sha256(convert_to(${expired}, 'UTF8'))`;
    expect(await code(rt`SELECT aa_security.superadmin_set_setting(${expired}, 'pricing_model_v2', 1, ${NOW()})`)).toBe(
      '42501',
    );
  });

  it('N11 an Admin can never create, change or sign out an Admin or the Super Admin through the account functions', async () => {
    const a = await adminWith(['accounts', 'teacher_approvals']);
    for (const role of ['admin', 'superadmin', 'student']) {
      expect(
        await code(
          rt`SELECT aa_security.admin_create_adult(${a.token}, ${role}, ${`r-${uniq()}@example.com`}, 'R', ${NOW()})`,
        ),
      ).toBe('42501');
    }
    const other = await adminWith(['audit_log']);
    for (const target of [superId, other.id]) {
      expect(
        (
          await one(
            rt<
              { r: boolean }[]
            >`SELECT aa_security.admin_set_status(${a.token}, ${target}, 'deactivated', 'x', ${NOW()}) AS r`,
          )
        ).r,
      ).toBe(false);
      expect(
        (
          await one(
            rt<
              { r: boolean }[]
            >`SELECT aa_security.admin_update_contact(${a.token}, ${target}, 'X', 'x@example.com', ${NOW()}) AS r`,
          )
        ).r,
      ).toBe(false);
    }
    expect(
      await code(rt`SELECT aa_security.admin_set_status(${a.token}, ${other.id}, 'superadmin', 'x', ${NOW()})`),
    ).toBe('22023');
    expect((await one(owner<{ role: string }[]>`SELECT role FROM accounts WHERE id = ${superId}`)).role).toBe(
      'superadmin',
    );
  });

  it('N12 a second Super Admin can never be bootstrapped', async () => {
    expect(await code(rt`SELECT aa_security.owner_bootstrap('two@example.com', 'Two', 'UTC', ${NOW()})`)).toBe('42501');
    expect(
      (await one(owner<{ n: number }[]>`SELECT count(*)::int AS n FROM accounts WHERE role = 'superadmin'`)).n,
    ).toBe(1);
  });

  it('N13 settings: unknown keys and out-of-range values are refused, nothing written', async () => {
    const before = await owner`SELECT key, value FROM platform_settings ORDER BY key`;
    expect(await code(rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'anything', 1, ${NOW()})`)).toBe(
      '22023',
    );
    expect(
      await code(rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'storage_stop_percent', 99, ${NOW()})`),
    ).toBe('22023');
    expect(
      await code(rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'file_mb_per_account', 0, ${NOW()})`),
    ).toBe('22023');
    expect(await owner`SELECT key, value FROM platform_settings ORDER BY key`).toEqual(before);
  });

  it('N14 MFA cannot be manufactured: sealed secret, no re-issue, sign-out after 5, account lock after 10', async () => {
    const a = await adminWith(['audit_log']);
    const { s: stored } = await one(
      owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${a.id}`,
    );
    expect(stored.includes(a.secret)).toBe(false);
    const t1 = await session(a.id);
    expect(
      (await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_pending_secret(${t1}, ${NOW()}) AS s`)).s,
    ).toBeNull();
    expect(
      (await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_enrol_start(${t1}, ${NOW()}) AS s`)).s,
    ).toBeNull();
    for (let i = 0; i < 4; i++) {
      expect(
        (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t1}, '000000', false, ${NOW()}) AS r`)).r,
      ).toBe('wrong_code');
    }
    expect(
      (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t1}, '000000', false, ${NOW()}) AS r`)).r,
    ).toBe('signed_out');
    for (let i = 0; i < 5; i++) {
      const t = await session(a.id);
      await rt`SELECT aa_security.mfa_check(${t}, '111111', false, ${NOW()})`;
    }
    const t2 = await session(a.id);
    const right = totp(a.secret, step() + 1);
    expect(
      (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t2}, ${right}, false, ${NOW()}) AS r`)).r,
    ).toBe('signed_out');
    expect(await rt`SELECT * FROM aa_security.session_lookup(${t2}, ${NOW()})`).toHaveLength(0);
  });

  it('N15 recovery codes and authenticator reset need a recent code check; parents have no factor', async () => {
    const a = await adminWith(['audit_log']);
    const fresh = await session(a.id);
    expect(await code(rt`SELECT aa_security.recovery_codes_issue(${fresh}, ${NOW()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.mfa_reset_own(${fresh}, ${NOW()})`)).toBe('42501');
    const { parent } = await family();
    expect(await code(rt`SELECT aa_security.mfa_enrol_start(${await session(parent)}, ${NOW()})`)).toBe('42501');
  });

  it('N16 tier O: a parent acts only on their own children', async () => {
    const f1 = await family();
    const f2 = await family();
    expect(await code(rt`SELECT aa_security.child_set_password(${f2.parent}, ${f1.child}, ${HASH}, ${NOW()})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.child_set_paused(${f2.parent}, ${f1.child}, true, ${NOW()})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.child_set_paused(${f2.parent}, ${superId}, true, ${NOW()})`)).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.parent_create_child(${superId}, 'kidxyz-1234', 'C', ${HASH}, 'UTC', ${NOW()})`),
    ).toBe('42501');
  });

  it('N17 sessions start only for accounts allowed to sign in, and never MFA-verified', async () => {
    const { parent } = await family();
    await owner`UPDATE accounts SET status = 'suspended' WHERE id = ${parent}`;
    expect(await code(rt`SELECT aa_security.session_create(${tok()}, ${parent}, 'email', ${NOW()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.session_create('short', ${superId}, 'email', ${NOW()})`)).toBe('22023');
    const t = await session(superId);
    expect(
      (await one(rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${t}, ${NOW()})`))
        .m,
    ).toBeNull();
  });

  it('N18 registration and password functions refuse privileged roles, students and non-Argon2id hashes', async () => {
    for (const role of ['admin', 'superadmin', 'student']) {
      expect(
        await code(rt`SELECT aa_security.account_register(${role}, 'r@example.com', 'R', ${HASH}, 'UTC', ${NOW()})`),
      ).toBe('42501');
    }
    expect(
      await code(rt`SELECT aa_security.account_register('parent', 'r@example.com', 'R', 'plain', 'UTC', ${NOW()})`),
    ).toBe('42501');
    const { child } = await family();
    expect(
      (await one(rt<{ r: boolean }[]>`SELECT aa_security.account_set_password(${child}, ${HASH}, NULL, ${NOW()}) AS r`))
        .r,
    ).toBe(false);
  });

  it('N19 a caller time more than 5 minutes from the database clock is refused (clock tolerance)', async () => {
    const t = await session(superId);
    for (const off of [-6, 6]) {
      const when = new Date(Date.now() + off * 60_000);
      expect(await code(rt`SELECT * FROM aa_security.session_lookup(${t}, ${when})`)).toBe('22023');
      expect(await code(rt`SELECT aa_security.mfa_check(${t}, '000000', false, ${when})`)).toBe('22023');
    }
    expect(await code(rt`SELECT * FROM aa_security.session_lookup(${t}, ${new Date(Date.now() - 60_000)})`)).toBe('ok');
  });
});

describe('DB-ROLE-2 positive: the operations the application needs still work (P)', () => {
  it('P01 sessions: create, look up, touch (never past the absolute expiry), revoke', async () => {
    const { parent } = await family();
    const t = await session(parent);
    expect(
      (await one(rt<{ account_id: string }[]>`SELECT * FROM aa_security.session_lookup(${t}, ${NOW()})`)).account_id,
    ).toBe(parent);
    await owner`UPDATE sessions SET absolute_expires_at = now() + interval '5 minutes' WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
    await rt`SELECT aa_security.session_touch(${t}, ${NOW()})`;
    const { ok } = await one(owner<{ ok: boolean }[]>`
      SELECT idle_expires_at <= absolute_expires_at AS ok FROM sessions WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`);
    expect(ok).toBe(true);
    await rt`SELECT aa_security.session_revoke(${t}, ${NOW()})`;
    expect(await rt`SELECT * FROM aa_security.session_lookup(${t}, ${NOW()})`).toHaveLength(0);
  });

  it('P02 codes are verified in the database; a code works once', async () => {
    const t = await session(superId);
    const st = step() + 1;
    expect(
      (
        await one(
          rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t}, ${totp(superSecret, st)}, false, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe('ok');
    expect(
      (
        await one(
          rt<{ r: string }[]>`SELECT aa_security.mfa_check(${t}, ${totp(superSecret, st)}, false, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe('wrong_code');
    expect(
      (await one(rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${t}, ${NOW()})`))
        .m,
    ).not.toBeNull();
  });

  it('P03 recovery codes: issued after a recent check, each works once', async () => {
    const a = await adminWith(['audit_log']);
    const { codes } = await one(
      rt<{ codes: string[] }[]>`SELECT aa_security.recovery_codes_issue(${a.token}, ${NOW()}) AS codes`,
    );
    expect(codes).toHaveLength(10);
    const t = await session(a.id);
    expect(
      (
        await one(
          rt<{ r: string }[]>`SELECT aa_security.mfa_redeem_recovery(${t}, ${codes[0]!.toLowerCase()}, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe('ok');
    const t2 = await session(a.id);
    expect(
      (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_redeem_recovery(${t2}, ${codes[0]!}, ${NOW()}) AS r`)).r,
    ).toBe('wrong_code');
  });

  it('P04 resetting one’s own authenticator after a recent check', async () => {
    const a = await adminWith(['audit_log']);
    await rt`SELECT aa_security.mfa_reset_own(${a.token}, ${NOW()})`;
    expect(await rt`SELECT 1 FROM mfa_factors WHERE account_id = ${a.id}`).toHaveLength(0);
  });

  it('P05 registration and email confirmation (the application consumes the token)', async () => {
    const { id } = await one(rt<{ id: string }[]>`
      SELECT aa_security.account_register('teacher', ${`reg-${uniq()}@example.com`}, 'Reg', ${HASH}, 'UTC', ${NOW()}) AS id`);
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.account_confirm_email(${id}, ${NOW()}) AS r`)).r).toBe(
      'teacher',
    );
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${id}`)).s).toBe(
      'pending_approval',
    );
    expect(
      (await one(rt<{ r: string | null }[]>`SELECT aa_security.account_confirm_email(${id}, ${NOW()}) AS r`)).r,
    ).toBeNull();
  });

  it('P06 passwords: a new password bumps the credential version, so old sessions stop working', async () => {
    const { parent } = await family();
    const keep = await session(parent);
    expect(
      (
        await one(
          rt<
            { r: boolean }[]
          >`SELECT aa_security.account_set_password(${parent}, ${HASH}, 'password_reset', ${NOW()}) AS r`,
        )
      ).r,
    ).toBe(true);
    expect(await rt`SELECT * FROM aa_security.session_lookup(${keep}, ${NOW()})`).toHaveLength(0);
  });

  it('P07 a parent adds a child, resets the child’s password, pauses and resumes', async () => {
    const { parent, child } = await family();
    expect(
      await rt`SELECT 1 FROM guardian_links WHERE parent_id = ${parent} AND student_id = ${child} AND status = 'active'`,
    ).toHaveLength(1);
    await rt`SELECT aa_security.child_set_password(${parent}, ${child}, ${HASH}, ${NOW()})`;
    await rt`SELECT aa_security.child_set_paused(${parent}, ${child}, true, ${NOW()})`;
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${child}`)).s).toBe('suspended');
    await rt`SELECT aa_security.child_set_paused(${parent}, ${child}, false, ${NOW()})`;
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${child}`)).s).toBe('active');
  });

  it('P08 a parent invites a teacher, withdraws and re-opens the invitation', async () => {
    const { parent } = await family();
    const W = 'Request withdrawn by the parent';
    const { id } = await one(
      rt<
        { id: string }[]
      >`SELECT aa_security.parent_invite_teacher(${parent}, ${`t-${uniq()}@example.com`}, 'T', ${NOW()}) AS id`,
    );
    await rt`INSERT INTO teacher_profiles (account_id, origin, added_by_parent_id, approval_status) VALUES (${id}, 'parent_added', ${parent}, 'draft')`;
    expect(
      (
        await one(
          rt<{ r: boolean }[]>`SELECT aa_security.teacher_invite_status(${parent}, ${id}, true, ${W}, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe(true);
    expect(
      (
        await one(
          rt<{ r: boolean }[]>`SELECT aa_security.teacher_invite_status(${parent}, ${id}, false, ${W}, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe(true);
  });

  it('P09 an Admin with permission adds, edits, deactivates, reactivates and approves', async () => {
    const a = await adminWith(['accounts', 'teacher_approvals']);
    const { id: t } = await one(
      rt<
        { id: string }[]
      >`SELECT aa_security.admin_create_adult(${a.token}, 'teacher', ${`at-${uniq()}@example.com`}, 'AT', ${NOW()}) AS id`,
    );
    const r = async (q: PromiseLike<{ r: boolean }[]>) => (await one(q)).r;
    expect(
      await r(
        rt`SELECT aa_security.admin_update_contact(${a.token}, ${t}, 'AT2', ${`at2-${uniq()}@example.com`}, ${NOW()}) AS r`,
      ),
    ).toBe(true);
    expect(await r(rt`SELECT aa_security.admin_approve_teacher(${a.token}, ${t}, ${NOW()}) AS r`)).toBe(true);
    expect(
      await r(rt`SELECT aa_security.admin_set_status(${a.token}, ${t}, 'deactivated', 'test', ${NOW()}) AS r`),
    ).toBe(true);
    expect(await r(rt`SELECT aa_security.admin_set_status(${a.token}, ${t}, 'active', NULL, ${NOW()}) AS r`)).toBe(
      true,
    );
  });

  it('P10 the Super Admin manages Admins and platform settings', async () => {
    const a = await adminWith(['audit_log']);
    expect(
      (
        await one(
          rt<
            { r: string }[]
          >`SELECT aa_security.superadmin_set_admin(${superTok}, ${a.id}, '{accounts,audit_log}', true, ${NOW()}) AS r`,
        )
      ).r,
    ).toBe('active');
    await rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'pricing_model_v2', 1, ${NOW()})`;
    await rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'pricing_model_v2', NULL, ${NOW()})`;
    expect(await rt`SELECT 1 FROM platform_settings WHERE key = 'pricing_model_v2'`).toHaveLength(0);
    await rt`SELECT aa_security.superadmin_set_admin(${superTok}, ${a.id}, '{}', false, ${NOW()})`;
    expect(await rt`SELECT * FROM aa_security.session_lookup(${a.token}, ${NOW()})`).toHaveLength(0);
  });

  it('P11 ordinary profile columns stay directly updatable', async () => {
    const { parent } = await family();
    expect(
      await code(rt`UPDATE accounts SET display_name = 'New', time_zone = 'Europe/London' WHERE id = ${parent}`),
    ).toBe('ok');
  });

  it('P12 the privilege picture: no superuser-like attribute, no CREATE on the definers’ path, narrow table grants', async () => {
    const { c } = await one(owner<{ c: boolean }[]>`
      SELECT has_schema_privilege('aa_runtime', 'public', 'CREATE') OR has_schema_privilege('aa_runtime', 'aa_security', 'CREATE') AS c`);
    expect(c).toBe(false);
    const { s } = await one(
      owner<
        { s: boolean }[]
      >`SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls AS s FROM pg_roles WHERE rolname = 'aa_runtime'`,
    );
    expect(s).toBe(false);
    const rows = await owner<{ t: string; p: string }[]>`
      SELECT table_name AS t, privilege_type AS p FROM information_schema.role_table_grants
      WHERE grantee = 'aa_runtime' AND table_schema = 'public'
        AND table_name IN ('accounts', 'admin_permissions', 'sessions', 'mfa_factors', 'recovery_codes', 'platform_settings') ORDER BY 1, 2`;
    expect(rows).toEqual([
      { t: 'accounts', p: 'SELECT' },
      { t: 'admin_permissions', p: 'SELECT' },
      { t: 'platform_settings', p: 'SELECT' },
    ]);
  });
});
