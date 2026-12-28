import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';

/**
 * DB-ROLE-2 (PROPOSED, not approved): protected functions for the sensitive identity-security
 * tables. Own throw-away database: migrations, then the proposed functions and grants, as the test
 * server's admin (owner / test set-up). Every statement under test runs on a real login as
 * aa_runtime. Negative tests (N) prove direct writes and privileged calls fail; positive tests (P)
 * prove the operations the application needs still work through the functions.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

const FUNCS = 'db/drafts/dbrole2_security_functions.PROPOSED.sql';
const GRANTS = 'db/drafts/dbrole2_grants.PROPOSED.sql';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$ZmFrZWhhc2hmb3J0ZXN0c29ubHk'; // pragma: allowlist secret (fake hash)

let owner: Pg;
let rt: Pg;
let admin: Pg;
let dbName: string;

const tok = () => randomBytes(32).toString('base64url');
const uniq = () => randomBytes(4).toString('hex');

/** RFC 6238 code for the given time step (otplib's defaults: SHA-1, 6 digits, 30 s). */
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
  await rt`SELECT * FROM aa_security.session_create(${t}, ${account})`;
  return t;
}

/** Enrols and confirms an authenticator through the functions; returns the secret and a verified session. */
async function enrol(account: string) {
  const t = await session(account);
  const { s } = await one(rt<{ s: Buffer }[]>`SELECT aa_security.mfa_enrol_start(${t}) AS s`);
  const { r } = await one(rt<{ r: string }[]>`SELECT aa_security.mfa_enrol_confirm(${t}, ${totp(s, step())}) AS r`);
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
  await owner.unsafe(await readFile(FUNCS, 'utf8'));
  await owner.unsafe(await readFile(GRANTS, 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });

  // P11 first: the first Super Admin is created through the function while none exists.
  ({ id: superId } = await one(
    rt<{ id: string }[]>`SELECT aa_security.owner_bootstrap('owner@example.com', 'Owner', 'Asia/Kolkata') AS id`,
  ));
  ({ secret: superSecret, token: superTok } = await enrol(superId));
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

async function fixtureParentWithChild() {
  const { id: parent } = await one(owner<{ id: string }[]>`
    INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${uniq()}@example.com`}, 'Parent')
    RETURNING id`);
  const pt = await session(parent);
  const { id: child } = await one(rt<{ id: string }[]>`
    SELECT aa_security.parent_create_child(${pt}, ${`kid${uniq()}-1234`}, 'Child', ${HASH}, 'Asia/Kolkata') AS id`);
  return { parent, pt, child };
}

async function adminWith(permissions: string[]) {
  const { id } = await one(rt<{ id: string }[]>`
    SELECT aa_security.superadmin_create_admin(${superTok}, ${`a-${uniq()}@example.com`}, 'Admin', ${permissions}) AS id`);
  const { token, secret } = await enrol(id);
  return { id, token, secret };
}

describe('DB-ROLE-2 negative: a compromised runtime credential cannot escalate (N)', () => {
  it('N01 promote to Super Admin or Admin, or create one, directly: refused', async () => {
    const { parent } = await fixtureParentWithChild();
    expect(await code(rt`UPDATE accounts SET role = 'superadmin' WHERE id = ${parent}`)).toBe('42501');
    expect(await code(rt`UPDATE accounts SET role = 'admin' WHERE id = ${parent}`)).toBe('42501');
    expect(
      await code(
        rt`INSERT INTO accounts (role, status, email, display_name) VALUES ('admin', 'active', 'x@example.com', 'X')`,
      ),
    ).toBe('42501');
    expect(
      await code(
        rt`INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', 'y@example.com', 'Y')`,
      ),
    ).toBe('42501');
  });

  it('N02 status, password, credential version, email and verification columns: refused', async () => {
    const { parent } = await fixtureParentWithChild();
    for (const set of [
      "status = 'active'",
      "status_reason = 'x'",
      `password_hash = 'x'`,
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
    const { parent } = await fixtureParentWithChild();
    expect(await code(rt`UPDATE sessions SET mfa_verified_at = now()`)).toBe('42501');
    expect(await code(rt`UPDATE sessions SET revoked_at = NULL`)).toBe('42501');
    expect(await code(rt`SELECT id_hash FROM sessions LIMIT 1`)).toBe('42501');
    expect(await code(rt`SELECT * FROM sessions LIMIT 1`)).toBe('42501');
    expect(await code(rt`DELETE FROM sessions`)).toBe('42501');
    expect(
      await code(rt`
        INSERT INTO sessions (id_hash, account_id, credential_version, idle_expires_at, absolute_expires_at, mfa_verified_at)
        VALUES (${randomBytes(32)}, ${parent}, 1, now() + interval '1 hour', now() + interval '2 hours', now())`),
    ).toBe('42501');
    // What the application still reads: who signed in when (admin.ts:288).
    expect(await code(rt`SELECT account_id, created_at FROM sessions LIMIT 1`)).toBe('ok');
  });

  it('N05 MFA factors and recovery codes: secrets and hashes unreadable, no direct write', async () => {
    expect(await code(rt`SELECT secret_enc FROM mfa_factors`)).toBe('42501');
    expect(await code(rt`UPDATE mfa_factors SET confirmed_at = now()`)).toBe('42501');
    expect(await code(rt`DELETE FROM mfa_factors`)).toBe('42501');
    expect(
      await code(rt`INSERT INTO mfa_factors (account_id, secret_enc) VALUES (${superId}, ${randomBytes(40)})`),
    ).toBe('42501');
    expect(await code(rt`SELECT code_hash FROM recovery_codes`)).toBe('42501');
    expect(await code(rt`UPDATE recovery_codes SET used_at = NULL`)).toBe('42501');
    expect(await code(rt`DELETE FROM recovery_codes`)).toBe('42501');
    expect(
      await code(rt`INSERT INTO recovery_codes (account_id, code_hash) VALUES (${superId}, ${randomBytes(32)})`),
    ).toBe('42501');
    expect(await code(rt`SELECT account_id, confirmed_at FROM mfa_factors`)).toBe('ok');
    expect(await code(rt`SELECT count(*) FROM recovery_codes WHERE used_at IS NULL`)).toBe('ok');
  });

  it('N06 platform settings: no direct write', async () => {
    expect(await code(rt`INSERT INTO platform_settings (key, value) VALUES ('pricing_model_v2', 1)`)).toBe('42501');
    expect(await code(rt`UPDATE platform_settings SET value = 1`)).toBe('42501');
    expect(await code(rt`DELETE FROM platform_settings`)).toBe('42501');
    expect(await code(rt`SELECT key, value FROM platform_settings`)).toBe('ok');
  });

  it('N07 guardian links: no insert; a revoked link cannot be re-activated; locking still works', async () => {
    const { parent, child } = await fixtureParentWithChild();
    const { id: other } = await one(owner<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`o-${uniq()}@example.com`}, 'Other')
      RETURNING id`);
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

  it('N08 internal helpers, keys and crypto are out of reach', async () => {
    for (const q of [
      `SELECT aa_security.actor('x', ARRAY['superadmin'])`,
      `SELECT * FROM aa_security.live_session('x')`,
      `SELECT aa_security.totp('\\x00'::bytea, 1)`,
      `SELECT aa_security.unseal('\\x00'::bytea)`,
      `SELECT aa_security.seal('\\x00'::bytea)`,
      `SELECT aa_security.key_for('mfa_secret')`,
      `SELECT aa_security.recovery_hash('x')`,
      `SELECT aa_security.check_code('${superId}', '000000', true)`,
      `SELECT aa_security.mfa_fail('\\x00'::bytea, '${superId}', 'X')`,
      `SELECT aa_security.audit('X_X', 'success', NULL, NULL, '{}')`,
      `SELECT aa_security.parent_of('x', '${superId}')`,
      `SELECT * FROM aa_security.keys`,
      `SELECT * FROM aa_security.session_policy`,
      `SELECT * FROM aa_security.mfa_failures`,
      `SELECT aa_crypto.gen_random_bytes(4)`,
    ]) {
      expect(await code(rt.unsafe(q)), q).toBe('42501');
    }
  });

  it('N09 the session HASH (what a table reader could see) never works in place of the token', async () => {
    const hashOfSuper = (
      await owner<{ h: string }[]>`
      SELECT encode(id_hash, 'hex') AS h FROM sessions WHERE account_id = ${superId} AND mfa_verified_at IS NOT NULL LIMIT 1`
    )[0]!.h;
    expect(
      await code(rt`SELECT aa_security.superadmin_create_admin(${hashOfSuper}, 'h@example.com', 'H', '{accounts}')`),
    ).toBe('42501');
    expect(
      await code(
        rt`SELECT aa_security.superadmin_create_admin(${'\\x' + hashOfSuper}, 'h@example.com', 'H', '{accounts}')`,
      ),
    ).toBe('42501');
  });

  it('N10 privileged functions refuse the wrong actor: no MFA, missing permission, wrong role, revoked, expired', async () => {
    const noMfa = await session(superId);
    expect(
      await code(rt`SELECT aa_security.superadmin_create_admin(${noMfa}, 'm@example.com', 'M', '{accounts}')`),
    ).toBe('42501');
    const audit = await adminWith(['audit_log']);
    expect(await code(rt`SELECT aa_security.admin_create_adult(${audit.token}, 'parent', 'n@example.com', 'N')`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.admin_approve_teacher(${audit.token}, ${superId})`)).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.superadmin_create_admin(${audit.token}, 'm2@example.com', 'M', '{accounts}')`),
    ).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.superadmin_set_admin(${audit.token}, ${audit.id}, '{accounts}', true)`),
    ).toBe('42501');
    const { pt } = await fixtureParentWithChild();
    expect(await code(rt`SELECT aa_security.admin_create_adult(${pt}, 'parent', 'q@example.com', 'Q')`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.superadmin_set_settings(${pt}, '{"pricing_model_v2": 1}')`)).toBe('42501');
    // Verified Super Admin sessions made on the fixture side (test set-up), then revoked / expired.
    const verified = async () => {
      const t = await session(superId);
      await owner`UPDATE sessions SET mfa_verified_at = now() WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
      return t;
    };
    const revoked = await verified();
    await rt`SELECT aa_security.session_revoke(${revoked})`;
    expect(await code(rt`SELECT aa_security.superadmin_set_settings(${revoked}, '{"pricing_model_v2": 1}')`)).toBe(
      '42501',
    );
    const expired = await verified();
    await owner`UPDATE sessions SET absolute_expires_at = now() - interval '1 second', idle_expires_at = now() - interval '1 second'
                WHERE id_hash = sha256(convert_to(${expired}, 'UTF8'))`;
    expect(await code(rt`SELECT aa_security.superadmin_set_settings(${expired}, '{"pricing_model_v2": 1}')`)).toBe(
      '42501',
    );
  });

  it('N11 an Admin can never create, change or sign out an Admin or the Super Admin through the account functions', async () => {
    const a = await adminWith(['accounts', 'teacher_approvals']);
    for (const role of ['admin', 'superadmin', 'student']) {
      expect(
        await code(rt`SELECT aa_security.admin_create_adult(${a.token}, ${role}, ${`r-${uniq()}@example.com`}, 'R')`),
      ).toBe('42501');
    }
    expect(
      (
        await one(
          rt<{ r: boolean }[]>`SELECT aa_security.admin_set_status(${a.token}, ${superId}, 'deactivated', 'x') AS r`,
        )
      ).r,
    ).toBe(false);
    expect(
      (
        await one(
          rt<
            { r: boolean }[]
          >`SELECT aa_security.admin_update_contact(${a.token}, ${superId}, 'X', 'x@example.com') AS r`,
        )
      ).r,
    ).toBe(false);
    const other = await adminWith(['audit_log']);
    expect(
      (
        await one(
          rt<{ r: boolean }[]>`SELECT aa_security.admin_set_status(${a.token}, ${other.id}, 'deactivated', 'x') AS r`,
        )
      ).r,
    ).toBe(false);
    expect(await code(rt`SELECT aa_security.admin_set_status(${a.token}, ${other.id}, 'superadmin', 'x')`)).toBe(
      '42501',
    );
    const { role } = await one(owner<{ role: string }[]>`SELECT role FROM accounts WHERE id = ${superId}`);
    expect(role).toBe('superadmin');
  });

  it('N12 a second Super Admin can never be bootstrapped', async () => {
    expect(await code(rt`SELECT aa_security.owner_bootstrap('two@example.com', 'Two', NULL)`)).toBe('42501');
    expect(
      (await one(owner<{ n: number }[]>`SELECT count(*)::int AS n FROM accounts WHERE role = 'superadmin'`)).n,
    ).toBe(1);
  });

  it('N13 settings: unknown keys and out-of-range values are refused, nothing written', async () => {
    const before = await owner`SELECT key AS k, value AS v FROM platform_settings ORDER BY key`;
    expect(await code(rt`SELECT aa_security.superadmin_set_settings(${superTok}, '{"anything": 1}')`)).toBe('22023');
    expect(
      await code(rt`SELECT aa_security.superadmin_set_settings(${superTok}, '{"storage_stop_percent": 99}')`),
    ).toBe('22023');
    expect(await code(rt`SELECT aa_security.superadmin_set_settings(${superTok}, '{"rate_new_per_day": 1.5}')`)).toBe(
      '22023',
    );
    expect(
      await code(
        rt`SELECT aa_security.superadmin_set_settings(${superTok}, '{"rate_new_per_day": 5, "file_mb_per_account": 0}')`,
      ),
    ).toBe('22023');
    expect(await owner`SELECT key AS k, value AS v FROM platform_settings ORDER BY key`).toEqual(before); // all or nothing
  });

  it('N14 MFA cannot be manufactured: sealed secret, no re-issue, sign-out after 5, account lock after 10, even for the right code', async () => {
    const a = await adminWith(['audit_log']);
    const { s: stored } = await one(
      owner<{ s: Buffer }[]>`SELECT secret_enc AS s FROM mfa_factors WHERE account_id = ${a.id}`,
    );
    expect(stored.equals(a.secret)).toBe(false);
    expect(stored.includes(a.secret)).toBe(false); // sealed, not stored as is
    const t1 = await session(a.id);
    expect((await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_pending_secret(${t1}) AS s`)).s).toBeNull();
    expect((await one(rt<{ s: Buffer | null }[]>`SELECT aa_security.mfa_enrol_start(${t1}) AS s`)).s).toBeNull();
    for (let i = 0; i < 4; i++) {
      expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_verify(${t1}, '000000') AS r`)).r).toBe(
        'wrong_code',
      );
    }
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_verify(${t1}, '000000') AS r`)).r).toBe('signed_out');
    // Fresh sessions do not reset the account's count: 10 failures in 15 minutes lock it.
    for (let i = 0; i < 5; i++) {
      const t = await session(a.id);
      await rt`SELECT aa_security.mfa_verify(${t}, '111111')`;
    }
    const t2 = await session(a.id);
    const right = totp(a.secret, step() + 1);
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_verify(${t2}, ${right}) AS r`)).r).toBe('locked');
    expect(
      (await one(rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${t2})`)).m,
    ).toBeNull();
  });

  it('N15 recovery codes need a recent MFA check to be issued; a session without one is refused', async () => {
    const a = await adminWith(['audit_log']);
    const fresh = await session(a.id);
    expect(await code(rt`SELECT aa_security.recovery_codes_issue(${fresh})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.mfa_reset_own(${fresh})`)).toBe('42501');
    const { pt } = await fixtureParentWithChild();
    expect(await code(rt`SELECT aa_security.mfa_enrol_start(${pt})`)).toBe('42501'); // parents have no factor
  });

  it('N16 parents act only on their own children', async () => {
    const f1 = await fixtureParentWithChild();
    const f2 = await fixtureParentWithChild();
    expect(await code(rt`SELECT aa_security.parent_set_child_password(${f2.pt}, ${f1.child}, ${HASH})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.parent_set_child_paused(${f2.pt}, ${f1.child}, true)`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.parent_set_child_paused(${f2.pt}, ${f2.parent}, true)`)).toBe('42501');
  });

  it('N17 sessions start only for accounts allowed to sign in, and never MFA-verified', async () => {
    const { parent } = await fixtureParentWithChild();
    await owner`UPDATE accounts SET status = 'suspended' WHERE id = ${parent}`;
    expect(await code(rt`SELECT * FROM aa_security.session_create(${tok()}, ${parent})`)).toBe('42501');
    expect(await code(rt`SELECT * FROM aa_security.session_create('short', ${superId})`)).toBe('22023');
    const t = await session(superId);
    const { m } = await one(
      rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${t})`,
    );
    expect(m).toBeNull();
  });

  it('N18 self-registration and password functions refuse privileged roles and non-Argon2id hashes', async () => {
    expect(
      await code(rt`SELECT aa_security.account_register('admin', 'r@example.com', 'R', ${HASH}, 'Asia/Kolkata')`),
    ).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.account_register('superadmin', 'r@example.com', 'R', ${HASH}, 'Asia/Kolkata')`),
    ).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.account_register('parent', 'r@example.com', 'R', 'plain', 'Asia/Kolkata')`),
    ).toBe('42501');
  });
});

describe('DB-ROLE-2 positive: the operations the application needs still work (P)', () => {
  it('P01 sessions: create, look up, touch (never past the absolute expiry), revoke', async () => {
    const { parent } = await fixtureParentWithChild();
    const t = await session(parent);
    const s = await one(
      rt<{ account_id: string; absolute_expires_at: Date }[]>`SELECT * FROM aa_security.session_lookup(${t})`,
    );
    expect(s.account_id).toBe(parent);
    await owner`UPDATE sessions SET absolute_expires_at = now() + interval '5 minutes' WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
    await rt`SELECT aa_security.session_touch(${t})`;
    const { ok } = await one(owner<{ ok: boolean }[]>`
      SELECT idle_expires_at <= absolute_expires_at AS ok FROM sessions WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`);
    expect(ok).toBe(true);
    await rt`SELECT aa_security.session_revoke(${t})`;
    expect(await rt`SELECT * FROM aa_security.session_lookup(${t})`).toHaveLength(0);
  });

  it('P02 enrolment and sign-in codes are verified in the database; the next code works once', async () => {
    const t = await session(superId);
    const st = step() + 1; // a later step than any used so far
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_verify(${t}, ${totp(superSecret, st)}) AS r`)).r).toBe(
      'ok',
    );
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_verify(${t}, ${totp(superSecret, st)}) AS r`)).r).toBe(
      'wrong_code',
    ); // replay
    const { m } = await one(
      rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${t})`,
    );
    expect(m).not.toBeNull();
  });

  it('P03 recovery codes: issued once after a recent check, each works once', async () => {
    const a = await adminWith(['audit_log']);
    const { codes } = await one(
      rt<{ codes: string[] }[]>`SELECT aa_security.recovery_codes_issue(${a.token}) AS codes`,
    );
    expect(codes).toHaveLength(10);
    expect(codes[0]).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const t = await session(a.id);
    expect(
      (await one(rt<{ r: string }[]>`SELECT aa_security.mfa_redeem_recovery(${t}, ${codes[0]!.toLowerCase()}) AS r`)).r,
    ).toBe('ok');
    const t2 = await session(a.id);
    expect((await one(rt<{ r: string }[]>`SELECT aa_security.mfa_redeem_recovery(${t2}, ${codes[0]!}) AS r`)).r).toBe(
      'wrong_code',
    );
    expect(
      (
        await one(
          rt<
            { n: number }[]
          >`SELECT count(*)::int AS n FROM recovery_codes WHERE account_id = ${a.id} AND used_at IS NULL`,
        )
      ).n,
    ).toBe(9);
  });

  it('P04 resetting one’s own authenticator after a recent check; every session must verify again', async () => {
    const a = await adminWith(['audit_log']);
    await rt`SELECT aa_security.mfa_reset_own(${a.token})`;
    expect(await rt`SELECT 1 FROM mfa_factors WHERE account_id = ${a.id}`).toHaveLength(0);
    const { m } = await one(
      rt<{ m: Date | null }[]>`SELECT mfa_verified_at AS m FROM aa_security.session_lookup(${a.token})`,
    );
    expect(m).toBeNull();
  });

  it('P05 self-registration and email confirmation (token issued by the application)', async () => {
    const email = `reg-${uniq()}@example.com`;
    const { id } = await one(
      rt<
        { id: string }[]
      >`SELECT aa_security.account_register('teacher', ${email}, 'Reg', ${HASH}, 'Asia/Kolkata') AS id`,
    );
    const t = tok();
    await rt`INSERT INTO one_time_tokens (account_id, purpose, token_hash, expires_at)
             VALUES (${id}, 'email_verify', sha256(convert_to(${t}, 'UTF8')), now() + interval '1 day')`;
    const r = await one(
      rt<{ account_id: string; role: string }[]>`SELECT * FROM aa_security.account_confirm_email(${t})`,
    );
    expect(r).toEqual({ account_id: id, role: 'teacher' });
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${id}`)).s).toBe(
      'pending_approval',
    );
    expect(await rt`SELECT * FROM aa_security.account_confirm_email(${t})`).toHaveLength(0); // used
  });

  it('P06 password by token and own change after re-check; both sign every session out', async () => {
    const { parent } = await fixtureParentWithChild();
    const keep = await session(parent);
    const t = tok();
    await rt`INSERT INTO one_time_tokens (account_id, purpose, token_hash, expires_at)
             VALUES (${parent}, 'password_reset', sha256(convert_to(${t}, 'UTF8')), now() + interval '1 hour')`;
    expect(
      (
        await one(
          rt<{ a: string }[]>`SELECT aa_security.account_set_password_by_token(${t}, 'password_reset', ${HASH}) AS a`,
        )
      ).a,
    ).toBe(parent);
    expect(await rt`SELECT * FROM aa_security.session_lookup(${keep})`).toHaveLength(0);
    const s = await session(parent);
    await rt`SELECT aa_security.session_reauth_result(${s}, true)`;
    await rt`SELECT aa_security.account_change_own_password(${s}, ${HASH})`;
    expect(await rt`SELECT * FROM aa_security.session_lookup(${s})`).toHaveLength(0);
  });

  it('P07 a parent adds a child, resets the child’s password, pauses and resumes', async () => {
    const { parent, pt, child } = await fixtureParentWithChild();
    expect(
      await rt`SELECT 1 FROM guardian_links WHERE parent_id = ${parent} AND student_id = ${child} AND status = 'active'`,
    ).toHaveLength(1);
    await rt`SELECT aa_security.parent_set_child_password(${pt}, ${child}, ${HASH})`;
    await rt`SELECT aa_security.parent_set_child_paused(${pt}, ${child}, true)`;
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${child}`)).s).toBe('suspended');
    await rt`SELECT aa_security.parent_set_child_paused(${pt}, ${child}, false)`;
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${child}`)).s).toBe('active');
  });

  it('P08 a parent invites a teacher, withdraws and re-opens the invitation', async () => {
    const { parent, pt } = await fixtureParentWithChild();
    const { id } = await one(
      rt<{ id: string }[]>`SELECT aa_security.parent_invite_teacher(${pt}, ${`t-${uniq()}@example.com`}, 'T') AS id`,
    );
    await rt`INSERT INTO teacher_profiles (account_id, origin, added_by_parent_id, approval_status) VALUES (${id}, 'parent_added', ${parent}, 'draft')`;
    expect(
      (
        await one(
          rt<{ r: boolean }[]>`SELECT aa_security.parent_teacher_invite_status(${pt}, ${id}, true, 'withdrawn') AS r`,
        )
      ).r,
    ).toBe(true);
    expect(
      (await one(rt<{ r: boolean }[]>`SELECT aa_security.parent_teacher_invite_status(${pt}, ${id}, false, NULL) AS r`))
        .r,
    ).toBe(true);
    expect((await one(rt<{ s: string }[]>`SELECT status AS s FROM accounts WHERE id = ${id}`)).s).toBe(
      'pending_approval',
    );
  });

  it('P09 an Admin with permission adds, edits, suspends and approves', async () => {
    const a = await adminWith(['accounts', 'teacher_approvals']);
    const { id: t } = await one(
      rt<
        { id: string }[]
      >`SELECT aa_security.admin_create_adult(${a.token}, 'teacher', ${`at-${uniq()}@example.com`}, 'AT') AS id`,
    );
    expect(
      (
        await one(
          rt<
            { r: boolean }[]
          >`SELECT aa_security.admin_update_contact(${a.token}, ${t}, 'AT2', ${`at2-${uniq()}@example.com`}) AS r`,
        )
      ).r,
    ).toBe(true);
    expect((await one(rt<{ r: boolean }[]>`SELECT aa_security.admin_approve_teacher(${a.token}, ${t}) AS r`)).r).toBe(
      true,
    );
    expect(
      (await one(rt<{ r: boolean }[]>`SELECT aa_security.admin_set_status(${a.token}, ${t}, 'suspended', 'test') AS r`))
        .r,
    ).toBe(true);
    expect(
      (await one(rt<{ r: boolean }[]>`SELECT aa_security.admin_set_status(${a.token}, ${t}, 'active', NULL) AS r`)).r,
    ).toBe(true);
  });

  it('P10 the Super Admin creates and changes Admins and sets platform settings', async () => {
    const a = await adminWith(['audit_log']);
    expect(
      (
        await one(
          rt<
            { r: boolean }[]
          >`SELECT aa_security.superadmin_set_admin(${superTok}, ${a.id}, '{accounts,audit_log}', true) AS r`,
        )
      ).r,
    ).toBe(true);
    expect(
      (await one(rt<{ p: string[] }[]>`SELECT permissions AS p FROM admin_permissions WHERE account_id = ${a.id}`)).p,
    ).toEqual(['accounts', 'audit_log']);
    expect(
      (
        await one(
          rt<
            { n: number }[]
          >`SELECT aa_security.superadmin_set_settings(${superTok}, '{"pricing_model_v2": 1, "rate_new_per_day": 5}') AS n`,
        )
      ).n,
    ).toBe(2);
    await rt`SELECT aa_security.superadmin_set_settings(${superTok}, '{"pricing_model_v2": null}')`;
    expect(await rt`SELECT 1 FROM platform_settings WHERE key = 'pricing_model_v2'`).toHaveLength(0);
    expect(
      (await one(rt<{ r: boolean }[]>`SELECT aa_security.superadmin_set_admin(${superTok}, ${a.id}, '{}', false) AS r`))
        .r,
    ).toBe(true);
    expect(await rt`SELECT * FROM aa_security.session_lookup(${a.token})`).toHaveLength(0);
  });

  it('P11 ordinary profile columns stay directly updatable (children.ts:303, teacherProfile.ts:247)', async () => {
    const { parent } = await fixtureParentWithChild();
    expect(
      await code(rt`UPDATE accounts SET display_name = 'New name', time_zone = 'Europe/London' WHERE id = ${parent}`),
    ).toBe('ok');
  });

  it('P12 every privileged change is audited in the same transaction, marked as written by the database', async () => {
    const rows = await owner<
      { t: string }[]
    >`SELECT DISTINCT event_type AS t FROM audit_events WHERE details->>'source' = 'db'`;
    const types = rows.map((r) => r.t);
    for (const t of [
      'OWNER_CREATED',
      'MFA_ENROLLED',
      'ADMIN_CREATED',
      'ADMIN_UPDATED',
      'PLATFORM_SETTINGS_SET',
      'CHILD_ACCOUNT_CREATED',
    ]) {
      expect(types).toContain(t);
    }
  });

  it('P13 the privilege picture: aa_runtime has no superuser-like attributes and no table privilege it should not', async () => {
    const { s } = await one(
      owner<
        { s: boolean }[]
      >`SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls AS s FROM pg_roles WHERE rolname = 'aa_runtime'`,
    );
    expect(s).toBe(false);
    const rows = await owner<{ t: string; p: string }[]>`
      SELECT table_name AS t, privilege_type AS p FROM information_schema.role_table_grants
      WHERE grantee = 'aa_runtime' AND table_schema = 'public'
        AND table_name IN ('accounts', 'admin_permissions', 'sessions', 'mfa_factors', 'recovery_codes', 'platform_settings')
      ORDER BY 1, 2`;
    expect(rows).toEqual([
      { t: 'accounts', p: 'SELECT' },
      { t: 'admin_permissions', p: 'SELECT' },
      { t: 'platform_settings', p: 'SELECT' },
    ]);
  });
});
