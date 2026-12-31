import { createHmac, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * DB-ROLE-2 rev 3 (BA review 29 Dec 2026 §4): audit rows are written by the protected functions themselves.
 * Every call below goes straight to the database on a real aa_runtime login, as a compromised runtime
 * credential would, never through the application. Each test proves that the change and its audit row come
 * together: the row exists with the application's event type and detail fields (AU-*), a change cannot
 * commit without its row (AX-*), and the row cannot be removed or altered afterwards (AI-*).
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$ZmFrZWhhc2hmb3J0ZXN0c29ubHk'; // pragma: allowlist secret (fake hash)

let owner: Pg, rt: Pg, admin: Pg, dbName: string;
const NOW = () => new Date();
const tok = () => randomBytes(32).toString('base64url');
const uniq = () => randomBytes(4).toString('hex');
const one = async <T>(p: PromiseLike<T[]>) => (await p)[0]!;
function totp(secret: Buffer, st: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(st));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[19]! & 15;
  return String((((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000).padStart(
    6,
    '0',
  );
}
/** The code for the current 30-second step plus `offset` (each step is accepted once). */
const codeAt = (secret: Buffer, offset: number) => totp(secret, Math.floor(Date.now() / 30_000) + offset);

type Row = {
  event_type: string;
  outcome: string;
  actor_id: string | null;
  subject_id: string | null;
  details: Record<string, unknown>;
};
/** Runs `call` and returns the audit rows it added. */
async function rows(call: () => PromiseLike<unknown>): Promise<Row[]> {
  const { m } = await one(owner<{ m: string }[]>`SELECT COALESCE(max(id), 0)::text AS m FROM audit_events`);
  await call();
  return owner<
    Row[]
  >`SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events WHERE id > ${m}::bigint ORDER BY id`;
}
const ev = (
  event_type: string,
  outcome: string,
  actor_id: string | null,
  subject_id: string | null,
  details: Record<string, unknown> = {},
) => ({
  event_type,
  outcome,
  actor_id,
  subject_id,
  details,
});
async function session(account: string, role = 'adult') {
  const t = tok();
  await rt`SELECT aa_security.session_create(${t}, ${account}, ${role === 'student' ? 'child' : 'email'}, ${NOW()})`;
  return t;
}
/** R-3 (0043): an open set-up window, fixture-side (these accounts never used a set-up link). */
async function window(account: string) {
  await owner`INSERT INTO aa_security.enrolment_windows (account_id, reason, opened_at, expires_at)
              VALUES (${account}, 'password_set', now(), now() + interval '24 hours') ON CONFLICT (account_id) DO NOTHING`;
}
async function verified(account: string) {
  const t = await session(account);
  await owner`UPDATE sessions SET mfa_verified_at = now() WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`;
  return t;
}
async function parent() {
  return (
    await one(owner<{ id: string }[]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${uniq()}@example.com`}, 'P') RETURNING id`)
  ).id;
}
const users = async (n: string) =>
  (await one(owner<{ n: number }[]>`SELECT count(*)::int AS n FROM accounts WHERE email = ${n}`)).n;

let superId: string, superTok: string, superSecret: Buffer;

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_dbrole2au_${uniq()}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName); // F-2 coverage run (AA_RUNTIME_F2=on)
  await owner`UPDATE aa_security.settings SET value = interval '5 minutes' WHERE key = 'clock_tolerance'`;
  await owner.unsafe(await readFile('db/drafts/dbrole2_grants.PROPOSED.sql', 'utf8'));
  await owner.unsafe(await readFile('db/drafts/dbrole2c_lock_only.PROPOSED.sql', 'utf8'));
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
  superId = (
    await one(rt<{ id: string }[]>`SELECT aa_security.owner_bootstrap('o@example.com', 'O', 'UTC', ${NOW()}) AS id`)
  ).id;
  await window(superId);
  superTok = await session(superId);
  superSecret = (await one(rt<{ s: Buffer }[]>`SELECT aa_security.mfa_enrol_start(${superTok}, ${NOW()}) AS s`)).s;
  await rt`SELECT aa_security.mfa_check(${superTok}, ${codeAt(superSecret, 0)}, true, ${NOW()})`;
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

describe('AU: a direct call writes the application’s audit row, exactly once', () => {
  it('AU-01 owner bootstrap, enrolment and code checks were audited', async () => {
    const all = await owner<
      Row[]
    >`SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events WHERE subject_id = ${superId} ORDER BY id`;
    expect(all).toEqual([
      ev('OWNER_SETUP_REQUESTED', 'success', null, superId),
      ev('SIGN_IN', 'success', superId, superId, { method: 'email' }),
      ev('MFA_ENROLLED', 'success', superId, superId),
    ]);
  });

  it('AU-02 sessions: SIGN_IN for adults, CHILD_LOGIN_SUCCEEDED for children; the method must match', async () => {
    const p = await parent();
    expect(await rows(() => session(p))).toEqual([ev('SIGN_IN', 'success', p, p, { method: 'email' })]);
    const c = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.parent_create_child(${p}, ${`k${uniq()}-1234`}, 'C', ${HASH}, 'UTC', ${NOW()}) AS id`,
      )
    ).id;
    expect(await rows(() => session(c, 'student'))).toEqual([ev('CHILD_LOGIN_SUCCEEDED', 'success', c, c)]);
    await expect(rt`SELECT aa_security.session_create(${tok()}, ${c}, 'email', ${NOW()})`).rejects.toMatchObject({
      code: '22023',
    });
    await expect(rt`SELECT aa_security.session_create(${tok()}, ${p}, NULL, ${NOW()})`).rejects.toMatchObject({
      code: '22023',
    });
  });

  it('AU-03 MFA: wrong code, success, recovery codes, recovery use and failure, reset', async () => {
    const t = await session(superId);
    expect(await rows(() => rt`SELECT aa_security.mfa_check(${t}, '000000', false, ${NOW()})`)).toEqual([
      ev('MFA_FAILED', 'failure', superId, superId, { signedOut: false }),
    ]);
    expect(
      await rows(() => rt`SELECT aa_security.mfa_check(${t}, ${codeAt(superSecret, 1)}, false, ${NOW()})`),
    ).toEqual([ev('MFA_SUCCEEDED', 'success', superId, superId)]);
    let codes: string[] = [];
    expect(
      await rows(async () => {
        codes = (await one(rt<{ c: string[] }[]>`SELECT aa_security.recovery_codes_issue(${t}, ${NOW()}) AS c`)).c;
      }),
    ).toEqual([ev('RECOVERY_CODES_CREATED', 'success', superId, superId)]);
    const t2 = await session(superId);
    expect(await rows(() => rt`SELECT aa_security.mfa_redeem_recovery(${t2}, 'AAAA-AAAA', ${NOW()})`)).toEqual([
      ev('RECOVERY_CODE_FAILED', 'failure', superId, superId, { signedOut: false }),
    ]);
    expect(await rows(() => rt`SELECT aa_security.mfa_redeem_recovery(${t2}, ${codes[0]!}, ${NOW()})`)).toEqual([
      ev('RECOVERY_CODE_USED', 'success', superId, superId, { remaining: 9 }),
    ]);
    // A separate Admin for the reset, so the Super Admin keeps its factor for the other tests.
    const a = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`a${uniq()}@example.com`}, 'A', '{audit_log}', ${NOW()}) AS id`,
      )
    ).id;
    const at = await verified(a);
    expect(await rows(() => rt`SELECT aa_security.mfa_reset_own(${at}, ${NOW()})`)).toEqual([
      ev('MFA_RESET', 'success', a, a),
      // R-3 (0043): the verified owner may set up a new authenticator: a window opens.
      expect.objectContaining({
        event_type: 'MFA_ENROL_WINDOW_OPENED',
        subject_id: a,
        details: expect.objectContaining({ reason: 'own_reset' }),
      }),
    ]);
  });

  it('AU-04 the signing-out wrong code and a revoked session are audited with signedOut', async () => {
    const a = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`b${uniq()}@example.com`}, 'B', '{audit_log}', ${NOW()}) AS id`,
      )
    ).id;
    await window(a);
    const t = await session(a);
    const s = (await one(rt<{ s: Buffer }[]>`SELECT aa_security.mfa_enrol_start(${t}, ${NOW()}) AS s`)).s;
    expect(s).toBeTruthy();
    for (let i = 0; i < 4; i++) await rt`SELECT aa_security.mfa_check(${t}, '000000', true, ${NOW()})`;
    expect(await rows(() => rt`SELECT aa_security.mfa_check(${t}, '000000', true, ${NOW()})`)).toEqual([
      ev('MFA_ENROL_FAILED', 'failure', a, a, { signedOut: true }),
    ]);
    expect(await rows(() => rt`SELECT aa_security.mfa_check(${t}, '000000', true, ${NOW()})`)).toEqual([
      ev('MFA_ENROL_FAILED', 'failure', a, a, { signedOut: true }),
    ]);
  });

  it('AU-05 accounts: sign-up, email confirmation, password set by link and changed', async () => {
    let id = '';
    expect(
      await rows(async () => {
        id = (
          await one(
            rt<
              { id: string }[]
            >`SELECT aa_security.account_register('teacher', ${`r${uniq()}@example.com`}, 'R', ${HASH}, 'UTC', ${NOW()}) AS id`,
          )
        ).id;
      }),
    ).toEqual([
      expect.objectContaining({
        event_type: 'SIGN_UP',
        outcome: 'success',
        actor_id: null,
        details: { role: 'teacher' },
      }),
    ]);
    expect(await rows(() => rt`SELECT aa_security.account_confirm_email(${id}, ${NOW()})`)).toEqual([
      ev('EMAIL_CONFIRMED', 'success', null, id),
    ]);
    expect(await rows(() => rt`SELECT aa_security.account_confirm_email(${id}, ${NOW()})`)).toEqual([]); // nothing changed
    expect(
      await rows(() => rt`SELECT aa_security.account_set_password(${id}, ${HASH}, 'password_reset', ${NOW()})`),
    ).toEqual([ev('PASSWORD_SET', 'success', id, id, { via: 'password_reset' })]);
    expect(await rows(() => rt`SELECT aa_security.account_set_password(${id}, ${HASH}, NULL, ${NOW()})`)).toEqual([
      ev('PASSWORD_CHANGE', 'success', id, id),
    ]);
    await expect(
      rt`SELECT aa_security.account_set_password(${id}, ${HASH}, 'anything', ${NOW()})`,
    ).rejects.toMatchObject({ code: '22023' });
  });

  it('AU-06 parents and children: create, reset, pause, resume, step-up', async () => {
    const p = await parent();
    let c = '';
    expect(
      await rows(async () => {
        c = (
          await one(
            rt<
              { id: string }[]
            >`SELECT aa_security.parent_create_child(${p}, ${`k${uniq()}-1234`}, 'C', ${HASH}, 'UTC', ${NOW()}) AS id`,
          )
        ).id;
      }),
    ).toEqual([expect.objectContaining({ event_type: 'CHILD_CREDENTIALS_CREATED', actor_id: p })]);
    expect(await rows(() => rt`SELECT aa_security.child_set_password(${p}, ${c}, ${HASH}, ${NOW()})`)).toEqual([
      ev('CHILD_PASSWORD_RESET', 'success', p, c),
    ]);
    expect(await rows(() => rt`SELECT aa_security.child_set_paused(${p}, ${c}, true, ${NOW()})`)).toEqual([
      ev('CHILD_PAUSED', 'success', p, c),
    ]);
    expect(await rows(() => rt`SELECT aa_security.child_set_paused(${p}, ${c}, false, ${NOW()})`)).toEqual([
      ev('CHILD_RESUMED', 'success', p, c),
    ]);
    const t = await session(p);
    expect(await rows(() => rt`SELECT aa_security.session_reauth(${t}, false, ${NOW()})`)).toEqual([
      ev('PARENT_REAUTH_FAILED', 'failure', p, p, { signedOut: false }),
    ]);
    expect(await rows(() => rt`SELECT aa_security.session_reauth(${t}, true, ${NOW()})`)).toEqual([
      ev('PARENT_REAUTH_SUCCEEDED', 'success', p, p),
    ]);
    // Step-up is a parent control: other roles are refused, and nothing is written.
    const other = await session(superId);
    expect(await rows(() => rt`SELECT aa_security.session_reauth(${other}, true, ${NOW()})`.catch(() => null))).toEqual(
      [],
    );
  });

  it('AU-07 teacher invitations: added, withdrawn, re-opened (two new event types)', async () => {
    const p = await parent();
    let teacher = '';
    expect(
      await rows(async () => {
        teacher = (
          await one(
            rt<
              { id: string }[]
            >`SELECT aa_security.parent_invite_teacher(${p}, ${`t${uniq()}@example.com`}, 'T', ${NOW()}) AS id`,
          )
        ).id;
      }),
    ).toEqual([expect.objectContaining({ event_type: 'TEACHER_ADDED_BY_PARENT', actor_id: p })]);
    await rt`INSERT INTO teacher_profiles (account_id, origin, added_by_parent_id, approval_status) VALUES (${teacher}, 'parent_added', ${p}, 'draft')`;
    const W = 'Request withdrawn by the parent';
    expect(
      await rows(() => rt`SELECT aa_security.teacher_invite_status(${p}, ${teacher}, true, ${W}, ${NOW()})`),
    ).toEqual([ev('TEACHER_REQUEST_WITHDRAWN', 'success', p, teacher)]);
    expect(
      await rows(() => rt`SELECT aa_security.teacher_invite_status(${p}, ${teacher}, false, ${W}, ${NOW()})`),
    ).toEqual([ev('TEACHER_REQUEST_REOPENED', 'success', p, teacher)]);
  });

  it('AU-08 Admin: create, update contact (field names only), deactivate, reactivate, approve', async () => {
    const a = (
      await one(
        rt<
          { id: string }[]
        >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`c${uniq()}@example.com`}, 'C', '{accounts,teacher_approvals}', ${NOW()}) AS id`,
      )
    ).id;
    const at = await verified(a);
    let t = '';
    expect(
      await rows(async () => {
        t = (
          await one(
            rt<
              { id: string }[]
            >`SELECT aa_security.admin_create_adult(${at}, 'teacher', ${`d${uniq()}@example.com`}, 'D', ${NOW()}) AS id`,
          )
        ).id;
      }),
    ).toEqual([expect.objectContaining({ event_type: 'ACCOUNT_CREATED', actor_id: a, details: { role: 'teacher' } })]);
    expect(
      await rows(
        () => rt`SELECT aa_security.admin_update_contact(${at}, ${t}, 'D2', ${`e${uniq()}@example.com`}, ${NOW()})`,
      ),
    ).toEqual([ev('ACCOUNT_UPDATED', 'success', a, t, { changed: 'name,email' })]);
    expect(
      await rows(() => rt`SELECT aa_security.admin_set_status(${at}, ${t}, 'deactivated', 'test', ${NOW()})`),
    ).toEqual([ev('ACCOUNT_DEACTIVATED', 'success', a, t, { role: 'teacher' })]);
    expect(
      await rows(() => rt`SELECT aa_security.admin_set_status(${at}, ${t}, 'pending_approval', NULL, ${NOW()})`),
    ).toEqual([ev('ACCOUNT_REACTIVATED', 'success', a, t, { status: 'pending_approval' })]);
    expect(await rows(() => rt`SELECT aa_security.admin_approve_teacher(${at}, ${t}, ${NOW()})`)).toEqual([
      ev('TEACHER_DECISION', 'success', a, t, { decision: 'approved' }),
    ]);
    expect(await rows(() => rt`SELECT aa_security.admin_approve_teacher(${at}, ${t}, ${NOW()})`)).toEqual([]); // already active
  });

  it('AU-09 Super Admin: create and update an Admin, storage limits, pricing switch, rate limits', async () => {
    let a = '';
    expect(
      await rows(async () => {
        a = (
          await one(
            rt<
              { id: string }[]
            >`SELECT aa_security.superadmin_create_admin(${superTok}, ${`f${uniq()}@example.com`}, 'F', '{audit_log,accounts}', ${NOW()}) AS id`,
          )
        ).id;
      }),
    ).toEqual([
      expect.objectContaining({
        event_type: 'ADMIN_CREATED',
        actor_id: superId,
        details: { permissions: 'audit_log,accounts' },
      }),
    ]);
    expect(
      await rows(() => rt`SELECT aa_security.superadmin_set_admin(${superTok}, ${a}, '{accounts}', false, ${NOW()})`),
    ).toEqual([ev('ADMIN_UPDATED', 'success', superId, a, { permissions: 'accounts', status: 'deactivated' })]);
    expect(
      await rows(
        () => rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'file_mb_per_account', 300, ${NOW()})`,
      ),
    ).toEqual([
      ev('STORAGE_LIMIT_CHANGED', 'success', superId, null, { setting: 'file_mb_per_account', from: 200, to: 300 }),
    ]);
    expect(
      await rows(
        () => rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'file_mb_per_account', 250, ${NOW()})`,
      ),
    ).toEqual([
      ev('STORAGE_LIMIT_CHANGED', 'success', superId, null, { setting: 'file_mb_per_account', from: 300, to: 250 }),
    ]);
    expect(
      await rows(() => rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'pricing_model_v2', 1, ${NOW()})`),
    ).toEqual([ev('PRICING_MODEL_SWITCHED', 'success', superId, null, { on: true })]);
    expect(
      await rows(() => rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'pricing_model_v2', NULL, ${NOW()})`),
    ).toEqual([ev('PRICING_MODEL_SWITCHED', 'success', superId, null, { on: false })]);
    expect(await rows(() => rt`SELECT aa_security.superadmin_set_rate_limits(${superTok}, 4, 6, ${NOW()})`)).toEqual([
      ev('RATE_LIMITS_CHANGED', 'success', superId, null, { activePerParent: 4, newPerDay: 6 }),
    ]);
    // A rate limit can no longer be set alone (it would have no RATE_LIMITS_CHANGED row of its own).
    await expect(
      rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'rate_new_per_day', 9, ${NOW()})`,
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      rt`SELECT aa_security.superadmin_set_setting(${superTok}, 'file_mb_per_account', NULL, ${NOW()})`,
    ).rejects.toMatchObject({ code: '22023' });
  });
});

describe('AX: a change cannot commit without its audit row', () => {
  it('AX-01 if the audit row cannot be written, the whole operation is rolled back (one case per tier)', async () => {
    // Fixture-side (owner): make audit inserts of the chosen type fail, as a full or broken audit table would.
    await owner.unsafe(`
      CREATE FUNCTION public.zz_audit_refuse() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN IF NEW.event_type = current_setting('zz.refuse', true) THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER zz_audit_refuse BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION public.zz_audit_refuse();
      ALTER DATABASE ${dbName} SET zz.refuse = 'none';`);
    const refuse = async (type: string, fn: (tx: Pg) => PromiseLike<unknown>) =>
      rt
        .begin(async (tx) => {
          await tx.unsafe(`SET LOCAL zz.refuse = '${type}'`);
          await fn(tx as unknown as Pg);
        })
        .then(
          () => 'committed',
          () => 'rolled back',
        );
    try {
      const email = `x${uniq()}@example.com`;
      expect(
        await refuse(
          'SIGN_UP',
          (tx) => tx`SELECT aa_security.account_register('parent', ${email}, 'X', ${HASH}, 'UTC', ${NOW()})`,
        ),
      ).toBe('rolled back');
      expect(await users(email)).toBe(0);
      const email2 = `y${uniq()}@example.com`;
      expect(
        await refuse(
          'ADMIN_CREATED',
          (tx) => tx`SELECT aa_security.superadmin_create_admin(${superTok}, ${email2}, 'Y', '{accounts}', ${NOW()})`,
        ),
      ).toBe('rolled back');
      expect(await users(email2)).toBe(0);
      const p = await parent();
      const t = tok();
      expect(
        await refuse('SIGN_IN', (tx) => tx`SELECT aa_security.session_create(${t}, ${p}, 'email', ${NOW()})`),
      ).toBe('rolled back');
      expect(await owner`SELECT 1 FROM sessions WHERE id_hash = sha256(convert_to(${t}, 'UTF8'))`).toHaveLength(0);
      const before = await owner`SELECT value FROM platform_settings WHERE key = 'file_mb_per_account'`;
      expect(
        await refuse(
          'STORAGE_LIMIT_CHANGED',
          (tx) => tx`SELECT aa_security.superadmin_set_setting(${superTok}, 'file_mb_per_account', 999, ${NOW()})`,
        ),
      ).toBe('rolled back');
      expect(await owner`SELECT value FROM platform_settings WHERE key = 'file_mb_per_account'`).toEqual(before);
      // Control: with the trigger present but not refusing, the same kind of call commits.
      expect(
        await refuse(
          'none',
          (tx) => tx`SELECT aa_security.account_register('parent', ${email}, 'X', ${HASH}, 'UTC', ${NOW()})`,
        ),
      ).toBe('committed');
    } finally {
      await owner.unsafe(
        `DROP TRIGGER zz_audit_refuse ON public.audit_events; DROP FUNCTION public.zz_audit_refuse(); ALTER DATABASE ${dbName} RESET zz.refuse;`,
      );
    }
  });

  it('AX-02 every granted function that changes a security state writes a row (catalog check)', async () => {
    const fns = await owner<{ f: string; body: string }[]>`
      SELECT p.proname AS f, p.prosrc AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'aa_security' AND has_function_privilege('aa_runtime', p.oid, 'EXECUTE') ORDER BY 1`;
    // No audit row existed for these before DB-ROLE-2 either: reads, idle extension, sign-out and enrolment start
    // (the factor only counts once confirmed, which is audited as MFA_ENROLLED).
    const unaudited = [
      'session_lookup',
      'session_touch',
      'session_revoke',
      // Stage B (0046, R-8): session_revoke_account is no longer granted; every account-wide revocation the runtime
      // can reach goes through aa_security.sessions_revoke(), which writes SESSIONS_REVOKED / CHILD_SESSIONS_REVOKED.
      'mfa_enrol_start',
      'mfa_pending_secret',
      'mfa_enrol_state', // R-3 (0043): read-only
    ];
    const missing = fns
      // R-3 (0043): window_open() writes MFA_ENROL_WINDOW_OPENED for the reopen function.
      .filter(
        (x) =>
          !unaudited.includes(x.f) &&
          !x.body.includes('aa_security.audit(') &&
          !x.body.includes('aa_security.window_open(') &&
          !x.body.includes('aa_security.sessions_revoke(') &&
          // Stage B (0046): relationship functions keep the application's business audit rows (residual R-9).
          !STAGE_B_RELATIONSHIP.includes(x.f),
      )
      .map((x) => x.f);
    expect(missing).toEqual([]);
    expect(
      fns
        .map((x) => x.f)
        .filter((f) => unaudited.includes(f))
        .sort(),
    ).toEqual([...unaudited].sort());
  });
});

/** Stage B (0046): actor-bound relationship functions; their LINK_* / MEETING_LINKS_* / RESOURCE_* rows stay in the app. */
const STAGE_B_RELATIONSHIP = [
  'link_request_create',
  'link_set_subjects',
  'link_end_by_parent',
  'link_accept',
  'link_decline',
  'link_system_step',
  'meeting_permission_grant',
  'meeting_permission_withdraw',
  'resource_share',
  'resource_unshare',
];

describe('AI: audit rows cannot be removed, altered or forged through the protected path', () => {
  it('AI-01 the runtime cannot UPDATE, DELETE or TRUNCATE audit rows, nor call the audit helper', async () => {
    const code = (p: PromiseLike<unknown>) =>
      Promise.resolve(p).then(
        () => 'ok',
        (e: { code?: string }) => e.code ?? 'error',
      );
    expect(await code(rt`UPDATE audit_events SET event_type = 'X_X_X'`)).toBe('42501');
    expect(await code(rt`DELETE FROM audit_events`)).toBe('42501');
    expect(await code(rt`TRUNCATE audit_events`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.audit('SIGN_IN', 'success', NULL, NULL, NULL, now())`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.token_account('x')`)).toBe('42501');
    // Even the owner cannot change a row: audit_events is append-only (0001).
    await expect(
      owner`UPDATE audit_events SET outcome = 'denied' WHERE id = (SELECT min(id) FROM audit_events)`,
    ).rejects.toThrow(/append-only/);
  });
});
