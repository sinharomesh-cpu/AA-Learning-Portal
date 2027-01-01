import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * DB-ROLE-3 Stage B (PO-39 implementation approval; migration 0046, number reserved by PO-40; NOT executed on any
 * shared database). Own throw-away database with the Stage B grants (dbrole2_3b_grants.PROPOSED.sql and the lock-only
 * triggers); every statement under test runs on a real aa_runtime login.
 * Proves: the runtime can no longer write the relationship tables directly (B-1, B-3); the acting parent or teacher
 * is always the account of a live session token and can never be named by the runtime; system steps change nothing
 * unless the data requires them; every session revocation the runtime can reach is audited with its cause (R-8);
 * R-9 Option A: every relationship change writes its business audit row in the same transaction, one per row (SB-A).
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

let owner: Pg;
let rt: Pg;
let admin: Pg;
let dbName: string;
const uniq = () => randomBytes(4).toString('hex');
const now = () => new Date();
const code = async (p: PromiseLike<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

/** A live session for an account, created as the application does (raw token; the database stores its hash). */
async function session(account: string, mfa = false) {
  const token = randomBytes(32).toString('base64url');
  const [{ role }] = await owner<[{ role: string }]>`SELECT role FROM accounts WHERE id = ${account}`;
  await rt`SELECT aa_security.session_create(${token}, ${account}, ${role === 'student' ? 'child' : 'email'}, ${now()})`;
  if (mfa) await owner`UPDATE sessions SET mfa_verified_at = now() WHERE account_id = ${account}`;
  return token;
}
async function parent() {
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${uniq()}@example.com`}, 'P') RETURNING id`;
  return id!;
}
async function family() {
  const p = await parent();
  const [{ id: child }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, username, display_name) VALUES ('student', 'active', ${`kid${uniq()}-1234`}, 'C') RETURNING id`;
  await owner`INSERT INTO student_profiles (account_id, grade, subjects) VALUES (${child}, 5, ${['maths', 'science']})`;
  await owner`INSERT INTO guardian_links (parent_id, student_id) VALUES (${p}, ${child})`;
  return { parent: p, child: child!, token: await session(p) };
}
async function teacher(approved = true) {
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, email, display_name, password_hash)
    VALUES ('teacher', ${approved ? 'active' : 'pending_approval'}, ${`t-${uniq()}@example.com`}, 'T', 'x') RETURNING id`;
  const [{ id: sa }] = await owner<[{ id: string }]>`SELECT id FROM accounts WHERE role = 'superadmin'`;
  await owner`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${id}, 'self_registered', ${approved ? 'approved' : 'submitted'}, ${['maths', 'science']}, ${[4, 5]},
                      ${approved ? sa : null}, ${approved ? new Date() : null})`;
  return { id: id!, token: approved ? await session(id!) : '' };
}
const request = (f: { token: string; child: string }, t: string, status = 'requested', subjects = ['maths']) =>
  rt<[{ id: string }]>`SELECT aa_security.link_request_create(${f.token}, ${t}, ${f.child}, ${subjects}, 'parent_added',
                         ${status}, 14, NULL, 'email', ${now()}) AS id`.then((r) => r[0]!.id);
const linkRow = (id: string) =>
  owner<
    [{ status: string; created_by_parent_id: string; subjects: string[]; ended_as: string | null }]
  >`SELECT status, created_by_parent_id, subjects, ended_as FROM teacher_student_links WHERE id = ${id}`.then(
    (r) => r[0]!,
  );
async function activeLink(f: { token: string; child: string }, t: { id: string; token: string }) {
  const id = await request(f, t.id);
  await rt`SELECT aa_security.link_accept(${t.token}, ${id}, ${now()})`;
  return id;
}
async function resource(t: string, subject = 'maths') {
  const [{ id: file }] = await owner<[{ id: string }]>`
    INSERT INTO stored_files (owner_id, purpose, media_type, byte_size, sha256, file_name, body)
    VALUES (${t}, 'teacher_resource', 'application/pdf', 5, ${Buffer.alloc(32)}, 'x.pdf', ${Buffer.from('%PDF-')}) RETURNING id`;
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO teacher_resources (teacher_id, file_id, title, subject) VALUES (${t}, ${file}, 'Notes', ${subject}) RETURNING id`;
  return id!;
}

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_dbrole3b_${uniq()}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner); // includes 0042-0046
  await applyF2IfOn(owner, dbName);
  for (const f of [
    'db/drafts/dbrole2_3b_grants.PROPOSED.sql',
    'db/drafts/dbrole2c_lock_only.PROPOSED.sql',
    'db/drafts/dbrole3b_lock_only.PROPOSED.sql',
  ])
    await owner.unsafe(await readFile(f, 'utf8'));
  await owner`INSERT INTO accounts (role, status, email, display_name) VALUES ('superadmin', 'active', 'owner@example.com', 'O')`;
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

describe('DB-ROLE-3 Stage B negative: the runtime cannot choose the acting parent or teacher (SB-N)', () => {
  it('SB-N01 B-1 closed: the exact G3-B1 bypass (direct request insert, then set active) is refused', async () => {
    const f = await family();
    const t = await teacher();
    expect(
      await code(rt`
      INSERT INTO teacher_student_links (teacher_id, student_id, created_by_parent_id, source, status, subjects, requested_at, expires_at)
      VALUES (${t.id}, ${f.child}, ${f.parent}, 'parent_added', 'requested', ${['maths']}, now(), now() + interval '14 days')`),
    ).toBe('42501');
    const id = await request(f, t.id);
    expect(
      await code(rt`UPDATE teacher_student_links SET status = 'active', answered_at = now() WHERE id = ${id}`),
    ).toBe('42501');
    expect((await linkRow(id)).status).toBe('requested');
  });

  it('SB-N02 created_by_parent_id is always the session parent; a parent cannot ask for another family child', async () => {
    const a = await family();
    const b = await family();
    const t = await teacher();
    const id = await request(a, t.id);
    expect((await linkRow(id)).created_by_parent_id).toBe(a.parent);
    expect(await code(request({ token: a.token, child: b.child }, t.id))).toBe('42501');
    // A teacher's or a child's session is not a parent's.
    expect(await code(request({ token: t.token, child: a.child }, t.id))).toBe('42501');
    const childToken = await session(a.child);
    expect(await code(request({ token: childToken, child: a.child }, t.id))).toBe('42501');
  });

  it('SB-N03 only the named teacher can accept or decline, only while the request waits and has not expired', async () => {
    const f = await family();
    const t = await teacher();
    const other = await teacher();
    const id = await request(f, t.id);
    expect(await code(rt`SELECT aa_security.link_accept(${other.token}, ${id}, ${now()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.link_decline(${other.token}, ${id}, 'no_time', NULL, ${now()})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.link_accept(${f.token}, ${id}, ${now()})`)).toBe('42501');
    const pending = await request(f, (await teacher()).id, 'pending');
    expect(await code(rt`SELECT aa_security.link_accept(${t.token}, ${pending}, ${now()})`)).toBe('42501');
    await owner`UPDATE teacher_student_links SET requested_at = now() - interval '20 days', expires_at = now() - interval '1 minute' WHERE id = ${id}`;
    expect(await code(rt`SELECT aa_security.link_accept(${t.token}, ${id}, ${now()})`)).toBe('42501');
    expect((await linkRow(id)).status).toBe('requested');
  });

  it('SB-N04 a revoked or expired session, or the stored hash in place of the raw token, never acts', async () => {
    const f = await family();
    const t = await teacher();
    const [{ h }] = await owner<[{ h: string }]>`
      SELECT encode(id_hash, 'hex') AS h FROM sessions WHERE account_id = ${f.parent} LIMIT 1`;
    expect(await code(request({ token: h, child: f.child }, t.id))).toBe('42501');
    const id = await request(f, t.id);
    await owner`UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE account_id = ${t.id}`;
    expect(await code(rt`SELECT aa_security.link_accept(${t.token}, ${id}, ${now()})`)).toBe('42501');
    await rt`SELECT aa_security.session_revoke(${f.token}, ${now()})`;
    expect(await code(request(f, (await teacher()).id))).toBe('42501');
  });

  it('SB-N05 B-3 closed: the exact G3-B3 bypass (direct meeting-permission insert naming the guardian) is refused', async () => {
    const f = await family();
    const t = await teacher();
    await activeLink(f, t);
    expect(
      await code(
        rt`INSERT INTO meeting_link_permissions (teacher_id, student_id, granted_by) VALUES (${t.id}, ${f.child}, ${f.parent})`,
      ),
    ).toBe('42501');
    const [{ id }] = await rt<[{ id: string }]>`
      SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()}) AS id`;
    expect(
      await code(
        rt`UPDATE meeting_link_permissions SET withdrawn_how = 'parent', withdrawn_by = ${f.parent} WHERE id = ${id}`,
      ),
    ).toBe('42501');
  });

  it('SB-N06 meeting permissions: only a guardian, only for a linked teacher; withdrawal only by a guardian', async () => {
    const f = await family();
    const b = await family();
    const t = await teacher();
    const unlinked = await teacher();
    await activeLink(f, t);
    expect(await code(rt`SELECT aa_security.meeting_permission_grant(${b.token}, ${t.id}, ${f.child}, ${now()})`)).toBe(
      '42501',
    );
    expect(
      await code(rt`SELECT aa_security.meeting_permission_grant(${f.token}, ${unlinked.id}, ${f.child}, ${now()})`),
    ).toBe('23514');
    const [{ id }] = await rt<[{ id: string }]>`
      SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()}) AS id`;
    expect(await code(rt`SELECT aa_security.meeting_permission_withdraw(${b.token}, ${id}, ${now()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.meeting_permission_withdraw(${t.token}, ${id}, ${now()})`)).toBe('42501');
  });

  it('SB-N07 resource shares: no direct write; only the owning teacher; only to a child linked for the subject', async () => {
    const f = await family();
    const t = await teacher();
    const other = await teacher();
    await activeLink(f, t);
    const res = await resource(t.id);
    expect(await code(rt`INSERT INTO resource_shares (resource_id, student_id) VALUES (${res}, ${f.child})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.resource_share(${other.token}, ${res}, ${f.child}, ${now()})`)).toBe(
      '42501',
    );
    const unlinked = await family();
    expect(await code(rt`SELECT aa_security.resource_share(${t.token}, ${res}, ${unlinked.child}, ${now()})`)).toBe(
      '23514',
    );
    const science = await resource(t.id, 'science'); // the link is for maths only
    expect(await code(rt`SELECT aa_security.resource_share(${t.token}, ${science}, ${f.child}, ${now()})`)).toBe(
      '23514',
    );
    await rt`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()})`;
    expect(await code(rt`UPDATE resource_shares SET unshared_at = now() WHERE resource_id = ${res}`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.resource_unshare(${other.token}, ${res}, ${f.child}, ${now()})`)).toBe(
      '42501',
    );
  });

  it('SB-N08 system steps change nothing unless the data requires them, and can never activate a link', async () => {
    const f = await family();
    const t = await teacher();
    const waiting = await request(f, t.id);
    const step = (id: string, s: string) =>
      rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${id}, ${s}, 14, ${now()}) AS ok`.then((r) => r[0]!.ok);
    expect(await step(waiting, 'expire')).toBe(false); // not yet expired
    expect(await step(waiting, 'narrow')).toBe(false); // the teacher teaches maths
    const unapproved = await teacher(false);
    const pending = await request(f, unapproved.id, 'pending');
    expect(await step(pending, 'send')).toBe(false); // the teacher is not approved
    expect(await code(step(waiting, 'activate'))).toBe('22023');
    expect((await linkRow(waiting)).status).toBe('requested');
    expect((await linkRow(pending)).status).toBe('pending');
  });

  it('SB-N09 subjects and ending: only a guardian of the child; an ended link stays ended', async () => {
    const f = await family();
    const b = await family();
    const t = await teacher();
    const id = await activeLink(f, t);
    expect(await code(rt`SELECT aa_security.link_set_subjects(${b.token}, ${id}, ${['science']}, ${now()})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.link_end_by_parent(${b.token}, ${id}, ${now()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.link_end_by_parent(${t.token}, ${id}, ${now()})`)).toBe('42501');
    await rt`SELECT aa_security.link_end_by_parent(${f.token}, ${id}, ${now()})`;
    expect(await code(rt`SELECT aa_security.link_set_subjects(${f.token}, ${id}, ${['maths']}, ${now()})`)).toBe(
      '42501',
    );
  });

  it('SB-N10 internal helpers are not callable by the runtime; PUBLIC has no EXECUTE on any Stage B function', async () => {
    const f = await family();
    expect(await code(rt`SELECT aa_security.user_actor(${f.token}, 'parent', ${now()})`)).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.sessions_revoke(${f.child}, 'SESSIONS_REVOKED', 'reset', NULL, ${now()})`),
    ).toBe('42501');
    const publicFns = await owner<{ f: string }[]>`
      SELECT p.proname AS f FROM pg_proc p WHERE p.pronamespace = 'aa_security'::regnamespace
        AND has_function_privilege('public', p.oid, 'EXECUTE')`;
    expect(publicFns).toEqual([]);
  });
});

describe('DB-ROLE-3 Stage B R-8: every session revocation the runtime can reach is audited (SB-R8)', () => {
  const rows = (subject: string, type: string) =>
    owner<Array<{ actor_id: string | null; details: { reason: string; count: number } }>>`
      SELECT actor_id, details FROM audit_events WHERE subject_id = ${subject} AND event_type = ${type} ORDER BY occurred_at`;
  const live = (account: string) =>
    owner<
      [{ n: number }]
    >`SELECT count(*)::int AS n FROM sessions WHERE account_id = ${account} AND revoked_at IS NULL`.then(
      (r) => r[0]!.n,
    );

  it('SB-R8a own sign-out, parent sign-out of a child and Admin deactivation each write one row with cause and count', async () => {
    const f = await family();
    await session(f.parent);
    expect(
      (await rt<[{ n: number }]>`SELECT aa_security.session_revoke_own_all(${f.token}, ${now()}) AS n`)[0]!.n,
    ).toBe(2);
    expect(await rows(f.parent, 'SESSIONS_REVOKED')).toEqual([
      { actor_id: f.parent, details: { reason: 'sign_out_everywhere', count: 2 } },
    ]);
    const g = await family();
    await session(g.child);
    await rt`SELECT aa_security.child_sessions_revoke(${g.parent}, ${g.child}, 'parent_request', ${now()})`;
    expect(await rows(g.child, 'CHILD_SESSIONS_REVOKED')).toEqual([
      { actor_id: g.parent, details: { reason: 'parent_request', count: 1 } },
    ]);
    expect(await code(rt`SELECT aa_security.child_sessions_revoke(${f.parent}, ${g.child}, 'reset', ${now()})`)).toBe(
      '42501',
    );
    // Admin with 'accounts' deactivates g's parent: the child (no other active parent) is signed out, audited.
    const [{ id: adm }] = await owner<[{ id: string }]>`
      INSERT INTO accounts (role, status, email, display_name) VALUES ('admin', 'active', ${`a-${uniq()}@example.com`}, 'A') RETURNING id`;
    const [{ id: sa }] = await owner<[{ id: string }]>`SELECT id FROM accounts WHERE role = 'superadmin'`;
    await owner`INSERT INTO admin_permissions (account_id, permissions, granted_by) VALUES (${adm}, ${['accounts']}, ${sa})`;
    const at = await session(adm, true);
    await session(g.child);
    expect(await code(rt`SELECT aa_security.admin_revoke_child_sessions(${at}, ${g.parent}, ${now()})`)).toBe('42501'); // still active
    await rt`SELECT aa_security.admin_set_status(${at}, ${g.parent}, 'deactivated', 'test', ${now()})`;
    expect(
      (await rt<[{ n: number }]>`SELECT aa_security.admin_revoke_child_sessions(${at}, ${g.parent}, ${now()}) AS n`)[0]!
        .n,
    ).toBe(1);
    expect(await live(g.child)).toBe(0);
    expect((await rows(g.child, 'CHILD_SESSIONS_REVOKED')).at(-1)).toEqual({
      actor_id: adm,
      details: { reason: 'parent_deactivated', count: 1 },
    });
  });

  it('SB-R8b if the audit row cannot be written, the revocation is rolled back', async () => {
    const f = await family();
    await owner.unsafe(`
      CREATE FUNCTION public.zz_audit_refuse_b() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN IF NEW.event_type = current_setting('zz.refuse_b', true) THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER zz_audit_refuse_b BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION public.zz_audit_refuse_b();`);
    try {
      const outcome = await rt
        .begin(async (tx) => {
          await tx.unsafe(`SET LOCAL zz.refuse_b = 'SESSIONS_REVOKED'`);
          await tx`SELECT aa_security.session_revoke_own_all(${f.token}, ${now()})`;
        })
        .then(
          () => 'committed',
          () => 'rolled back',
        );
      expect(outcome).toBe('rolled back');
      expect(await live(f.parent)).toBe(1);
      expect(await rows(f.parent, 'SESSIONS_REVOKED')).toEqual([]);
    } finally {
      await owner.unsafe(
        `DROP TRIGGER zz_audit_refuse_b ON public.audit_events; DROP FUNCTION public.zz_audit_refuse_b();`,
      );
    }
  });

  it('SB-R8c the runtime can no longer sign an arbitrary account out without a row', async () => {
    const f = await family();
    expect(await code(rt`SELECT aa_security.session_revoke_account(${f.parent}, ${now()})`)).toBe('42501');
    expect(await code(rt`UPDATE sessions SET revoked_at = now() WHERE account_id = ${f.parent}`)).toBe('42501');
    const [{ can }] = await owner<[{ can: boolean }]>`
      SELECT has_function_privilege('aa_runtime', 'aa_security.session_revoke_account(uuid, timestamptz)', 'EXECUTE') AS can`;
    expect(can).toBe(false);
    expect(await live(f.parent)).toBe(1);
  });

  it('SB-R8d a password change ends every session inside the protected function (no separate call)', async () => {
    const p = await parent();
    await session(p);
    await session(p);
    const hash = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g'; // pragma: allowlist secret (synthetic, not a real hash)
    await rt`SELECT aa_security.account_set_password(${p}, ${hash}, NULL, ${now()})`;
    expect(await live(p)).toBe(0);
  });
});

describe('DB-ROLE-3 Stage B positive: the life cycles the application needs still work (SB-P)', () => {
  it('SB-P01 request (pending) -> sent on approval -> accepted -> subjects changed -> narrowed -> ended', async () => {
    const f = await family();
    const t = await teacher(false);
    const id = await request(f, t.id, 'pending', ['maths', 'science']);
    await owner`UPDATE accounts SET status = 'active' WHERE id = ${t.id}`;
    await owner`UPDATE teacher_profiles SET approval_status = 'approved', decided_at = now(),
                decided_by = (SELECT id FROM accounts WHERE role = 'superadmin') WHERE account_id = ${t.id}`;
    const token = await session(t.id);
    expect(
      (await rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${id}, 'send', 14, ${now()}) AS ok`)[0]!.ok,
    ).toBe(true);
    expect((await rt<[{ s: string }]>`SELECT aa_security.link_accept(${token}, ${id}, ${now()}) AS s`)[0]!.s).toBe(
      f.child,
    );
    expect((await linkRow(id)).status).toBe('active');
    await rt`SELECT aa_security.link_set_subjects(${f.token}, ${id}, ${['maths', 'science']}, ${now()})`;
    await owner`UPDATE teacher_profiles SET subjects = ${['maths']} WHERE account_id = ${t.id}`;
    expect(
      (await rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${id}, 'narrow', 14, ${now()}) AS ok`)[0]!.ok,
    ).toBe(true);
    expect((await linkRow(id)).subjects).toEqual(['maths']);
    expect(
      (await rt<[{ r: string }]>`SELECT aa_security.link_end_by_parent(${f.token}, ${id}, ${now()}) AS r`)[0]!.r,
    ).toBe('removed');
    expect((await linkRow(id)).status).toBe('removed');
  });

  it('SB-P02 decline, withdraw and expiry', async () => {
    const f = await family();
    const t = await teacher();
    const a = await request(f, t.id);
    await rt`SELECT aa_security.link_decline(${t.token}, ${a}, 'no_time', 'Full this term', ${now()})`;
    expect(await linkRow(a)).toMatchObject({ status: 'removed', ended_as: 'declined' });
    const b = await request(f, t.id);
    expect(
      (await rt<[{ r: string }]>`SELECT aa_security.link_end_by_parent(${f.token}, ${b}, ${now()}) AS r`)[0]!.r,
    ).toBe('withdrawn');
    const c = await request(f, t.id);
    await owner`UPDATE teacher_student_links SET requested_at = now() - interval '20 days', expires_at = now() - interval '1 minute' WHERE id = ${c}`;
    expect(
      (await rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${c}, 'expire', 14, ${now()}) AS ok`)[0]!.ok,
    ).toBe(true);
    expect(await linkRow(c)).toMatchObject({ status: 'removed', ended_as: 'expired' });
  });

  it('SB-P03 meeting permission grant and withdraw record the session parent', async () => {
    const f = await family();
    const t = await teacher();
    await activeLink(f, t);
    const [{ id }] = await rt<[{ id: string }]>`
      SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()}) AS id`;
    expect(
      (
        await rt<[{ ok: boolean }]>`SELECT aa_security.meeting_permission_withdraw(${f.token}, ${id}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(true);
    const [m] = await owner<[{ granted_by: string; withdrawn_by: string; withdrawn_how: string }]>`
      SELECT granted_by, withdrawn_by, withdrawn_how FROM meeting_link_permissions WHERE id = ${id}`;
    expect(m).toEqual({ granted_by: f.parent, withdrawn_by: f.parent, withdrawn_how: 'parent' });
    expect(
      (
        await rt<[{ ok: boolean }]>`SELECT aa_security.meeting_permission_withdraw(${f.token}, ${id}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(false);
  });

  it('SB-P04 share (idempotent) and unshare by the owning teacher', async () => {
    const f = await family();
    const t = await teacher();
    await activeLink(f, t);
    const res = await resource(t.id);
    const [{ id }] = await rt<
      [{ id: string | null }]
    >`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()}) AS id`;
    expect(id).not.toBeNull();
    const [{ id: again }] = await rt<
      [{ id: string | null }]
    >`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()}) AS id`;
    expect(again).toBeNull();
    expect(
      (
        await rt<[{ ok: boolean }]>`SELECT aa_security.resource_unshare(${t.token}, ${res}, ${f.child}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(true);
    expect(
      (
        await rt<[{ ok: boolean }]>`SELECT aa_security.resource_unshare(${t.token}, ${res}, ${f.child}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(false);
  });
});

describe('DB-ROLE-3 Stage B R-9 Option A: the protected functions write the business audit rows (SB-A)', () => {
  type Row = {
    event_type: string;
    outcome: string;
    actor_id: string | null;
    subject_id: string | null;
    details: Record<string, unknown>;
  };
  /** Business rows (the four families) inserted after the mark (audit id), oldest first. */
  const business = (since: number) =>
    owner<Row[]>`
      SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events
      WHERE id > ${since} AND (event_type LIKE 'LINK_%' OR event_type LIKE 'TEACHER_LINK_%'
            OR event_type LIKE 'MEETING_LINKS_%' OR event_type LIKE 'RESOURCE_%')
      ORDER BY id`;
  const mark = async () => {
    const [{ m }] = await owner<[{ m: string }]>`SELECT COALESCE(max(id), 0)::text AS m FROM audit_events`;
    return Number(m);
  };

  it('SB-A01 each relationship change writes exactly its existing event type, actor = session account, correct subject and context', async () => {
    const f = await family();
    const t = await teacher();
    let since = await mark();
    const id = await request(f, t.id);
    expect(await business(since)).toEqual([
      {
        event_type: 'LINK_REQUEST_SENT',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: t.id,
        details: { request: id, status: 'requested', newAccount: false },
      },
    ]);
    since = await mark();
    await rt`SELECT aa_security.link_accept(${t.token}, ${id}, ${now()})`;
    await rt`SELECT aa_security.link_set_subjects(${f.token}, ${id}, ${['science', 'maths']}, ${now()})`;
    await rt`SELECT aa_security.link_end_by_parent(${f.token}, ${id}, ${now()})`;
    expect(await business(since)).toEqual([
      {
        event_type: 'LINK_REQUEST_ACCEPTED',
        outcome: 'success',
        actor_id: t.id,
        subject_id: f.child,
        details: { request: id, subjects: 'maths' },
      },
      {
        event_type: 'TEACHER_LINK_CHANGED',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: t.id,
        details: { link: id, subjects: 'maths,science', removed: '' },
      },
      {
        event_type: 'TEACHER_LINK_REMOVED',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: t.id,
        details: { link: id },
      },
    ]);
    since = await mark();
    const w = await request(f, t.id);
    await rt`SELECT aa_security.link_end_by_parent(${f.token}, ${w}, ${now()})`;
    const d = await request(f, t.id);
    await rt`SELECT aa_security.link_decline(${t.token}, ${d}, 'no_time', 'Private note', ${now()})`;
    const rows = await business(since);
    expect(rows.map((r) => r.event_type)).toEqual([
      'LINK_REQUEST_SENT',
      'LINK_REQUEST_WITHDRAWN',
      'LINK_REQUEST_SENT',
      'LINK_REQUEST_DECLINED',
    ]);
    expect(rows[1]).toMatchObject({ actor_id: f.parent, subject_id: t.id, details: { request: w } });
    // FR-038.12: the reason is audited, the free-text note never is.
    expect(rows[3]).toEqual({
      event_type: 'LINK_REQUEST_DECLINED',
      outcome: 'success',
      actor_id: t.id,
      subject_id: f.child,
      details: { request: d, reason: 'no_time' },
    });
    expect(JSON.stringify(rows)).not.toContain('Private note');
  });

  it('SB-A02 system steps write their own rows with no actor; meeting permissions and shares write theirs', async () => {
    const f = await family();
    const t = await teacher(false);
    const pending = await request(f, t.id, 'pending', ['maths', 'science']);
    await owner`UPDATE accounts SET status = 'active' WHERE id = ${t.id}`;
    await owner`UPDATE teacher_profiles SET approval_status = 'approved', decided_at = now(),
                decided_by = (SELECT id FROM accounts WHERE role = 'superadmin') WHERE account_id = ${t.id}`;
    const tt = await session(t.id);
    let since = await mark();
    await rt`SELECT aa_security.link_system_step(${pending}, 'send', 14, ${now()})`;
    await owner`UPDATE teacher_profiles SET subjects = ${['maths']} WHERE account_id = ${t.id}`;
    await rt`SELECT aa_security.link_system_step(${pending}, 'narrow', NULL, ${now()})`;
    await owner`UPDATE teacher_profiles SET subjects = ${['science']} WHERE account_id = ${t.id}`;
    await rt`SELECT aa_security.link_system_step(${pending}, 'narrow', NULL, ${now()})`;
    const e = await request(f, t.id, 'requested', ['science']);
    await owner`UPDATE teacher_student_links SET requested_at = now() - interval '20 days', expires_at = now() - interval '1 minute' WHERE id = ${e}`;
    await rt`SELECT aa_security.link_system_step(${e}, 'expire', NULL, ${now()})`;
    expect(await business(since)).toEqual([
      {
        event_type: 'LINK_REQUEST_SENT',
        outcome: 'success',
        actor_id: null,
        subject_id: t.id,
        details: { request: pending, status: 'requested', onApproval: true },
      },
      {
        event_type: 'TEACHER_LINK_SUBJECTS_REDUCED',
        outcome: 'success',
        actor_id: null,
        subject_id: t.id,
        details: { link: pending, removed: 'science' },
      },
      {
        event_type: 'TEACHER_LINK_ENDED_SUBJECTS',
        outcome: 'success',
        actor_id: null,
        subject_id: t.id,
        details: { link: pending },
      },
      {
        event_type: 'LINK_REQUEST_SENT',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: t.id,
        details: { request: e, status: 'requested', newAccount: false },
      },
      {
        event_type: 'LINK_REQUEST_EXPIRED',
        outcome: 'success',
        actor_id: null,
        subject_id: t.id,
        details: { request: e },
      },
    ]);
    // It ends at its expiry time, as before Stage B.
    const [{ same }] = await owner<[{ same: boolean }]>`
      SELECT removed_at = expires_at AS same FROM teacher_student_links WHERE id = ${e}`;
    expect(same).toBe(true);

    const link = await request(f, t.id, 'requested', ['science']);
    await rt`SELECT aa_security.link_accept(${tt}, ${link}, ${now()})`;
    const res = await resource(t.id, 'science');
    since = await mark();
    const [{ id: perm }] = await rt<[{ id: string }]>`
      SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()}) AS id`;
    await rt`SELECT aa_security.meeting_permission_withdraw(${f.token}, ${perm}, ${now()})`;
    const [{ id: share }] = await rt<[{ id: string }]>`
      SELECT aa_security.resource_share(${tt}, ${res}, ${f.child}, ${now()}) AS id`;
    await rt`SELECT aa_security.resource_unshare(${tt}, ${res}, ${f.child}, ${now()})`;
    expect(await business(since)).toEqual([
      {
        event_type: 'MEETING_LINKS_ALLOWED',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: f.child,
        details: { permission: perm },
      },
      {
        event_type: 'MEETING_LINKS_STOPPED',
        outcome: 'success',
        actor_id: f.parent,
        subject_id: f.child,
        details: { permission: perm },
      },
      {
        event_type: 'RESOURCE_SHARED',
        outcome: 'success',
        actor_id: t.id,
        subject_id: f.child,
        details: { resourceId: res, share, subject: 'science' },
      },
      {
        event_type: 'RESOURCE_UNSHARED',
        outcome: 'success',
        actor_id: t.id,
        subject_id: f.child,
        details: { resourceId: res },
      },
    ]);
  });

  it('SB-A03 per-row granularity: three children, three requests, three rows; a share to three children, three rows', async () => {
    const p = await parent();
    const token = await session(p);
    const kids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const [{ id }] = await owner<[{ id: string }]>`
        INSERT INTO accounts (role, status, username, display_name) VALUES ('student', 'active', ${`kid${uniq()}-1234`}, 'C') RETURNING id`;
      await owner`INSERT INTO student_profiles (account_id, grade, subjects) VALUES (${id}, 5, ${['maths']})`;
      await owner`INSERT INTO guardian_links (parent_id, student_id) VALUES (${p}, ${id})`;
      kids.push(id!);
    }
    const t = await teacher();
    const since = await mark();
    const ids: string[] = [];
    for (const k of kids) ids.push(await request({ token, child: k }, t.id));
    for (const id of ids) await rt`SELECT aa_security.link_accept(${t.token}, ${id}, ${now()})`;
    const res = await resource(t.id);
    for (const k of kids) await rt`SELECT aa_security.resource_share(${t.token}, ${res}, ${k}, ${now()})`;
    const rows = await business(since);
    const by = (type: string) => rows.filter((r) => r.event_type === type);
    expect(by('LINK_REQUEST_SENT').map((r) => r.details.request)).toEqual(ids);
    expect(by('LINK_REQUEST_ACCEPTED').map((r) => r.subject_id)).toEqual(kids);
    expect(
      by('RESOURCE_SHARED')
        .map((r) => r.subject_id)
        .sort(),
    ).toEqual([...kids].sort());
    expect(rows).toHaveLength(9);
  });

  it('SB-A04 no change, no row: repeated or unnecessary calls write nothing', async () => {
    const f = await family();
    const t = await teacher();
    const id = await activeLink(f, t);
    const res = await resource(t.id);
    const [{ id: perm }] = await rt<[{ id: string }]>`
      SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()}) AS id`;
    await rt`SELECT aa_security.meeting_permission_withdraw(${f.token}, ${perm}, ${now()})`;
    await rt`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()})`;
    const since = await mark();
    expect(
      (
        await rt<
          [{ ok: boolean }]
        >`SELECT aa_security.link_set_subjects(${f.token}, ${id}, ${['maths']}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(false);
    expect(
      (await rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${id}, 'narrow', NULL, ${now()}) AS ok`)[0]!.ok,
    ).toBe(false);
    expect(
      (await rt<[{ ok: boolean }]>`SELECT aa_security.link_system_step(${id}, 'expire', NULL, ${now()}) AS ok`)[0]!.ok,
    ).toBe(false);
    expect(
      (
        await rt<[{ ok: boolean }]>`SELECT aa_security.meeting_permission_withdraw(${f.token}, ${perm}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(false);
    expect(
      (
        await rt<
          [{ id: string | null }]
        >`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()}) AS id`
      )[0]!.id,
    ).toBeNull();
    const other = await family();
    expect(
      (
        await rt<
          [{ ok: boolean }]
        >`SELECT aa_security.resource_unshare(${t.token}, ${res}, ${other.child}, ${now()}) AS ok`
      )[0]!.ok,
    ).toBe(false);
    expect(await business(since)).toEqual([]);
  });

  it('SB-A05 a refused call changes nothing and writes no row; the actor is never a parameter', async () => {
    const a = await family();
    const b = await family();
    const t = await teacher();
    const id = await activeLink(a, t);
    const since = await mark();
    expect(await code(request({ token: b.token, child: a.child }, t.id))).toBe('42501');
    expect(await code(rt`SELECT aa_security.link_end_by_parent(${b.token}, ${id}, ${now()})`)).toBe('42501');
    expect(await code(rt`SELECT aa_security.link_set_subjects(${b.token}, ${id}, ${['science']}, ${now()})`)).toBe(
      '42501',
    );
    expect(await code(rt`SELECT aa_security.meeting_permission_grant(${b.token}, ${t.id}, ${a.child}, ${now()})`)).toBe(
      '42501',
    );
    expect(await business(since)).toEqual([]);
    expect((await linkRow(id)).status).toBe('active');
    // An unknown context is refused (it can only describe the parent's action, never name an actor).
    expect(
      await code(rt`SELECT aa_security.link_request_create(${a.token}, ${t.id}, ${a.child}, ${['maths']},
                          'parent_added', 'requested', 14, NULL, ${b.parent}, ${now()})`),
    ).toBe('42501');
    // No function that writes a business row takes an acting account: only the session token.
    const params = await owner<{ f: string; args: string }[]>`
      SELECT p.proname AS f, pg_get_function_arguments(p.oid) AS args FROM pg_proc p
      WHERE p.pronamespace = 'aa_security'::regnamespace AND p.proname IN ('link_request_create', 'link_set_subjects',
        'link_end_by_parent', 'link_accept', 'link_decline', 'meeting_permission_grant', 'meeting_permission_withdraw',
        'resource_share', 'resource_unshare')`;
    expect(params).toHaveLength(9);
    for (const p of params) {
      expect(p.args).toMatch(/^p_token text,/);
      expect(p.args).not.toMatch(/p_(parent|actor|by|granted_by|teacher_actor)\b/);
    }
  });

  it('SB-A06 transaction integrity: a failed audit insert rolls the change back; the retry writes exactly one row', async () => {
    const f = await family();
    const t = await teacher();
    const live = await activeLink(f, t);
    const res = await resource(t.id);
    await owner.unsafe(`
      CREATE FUNCTION public.zz_audit_refuse_a() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN IF NEW.event_type = current_setting('zz.refuse_a', true) THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END $f$;
      CREATE TRIGGER zz_audit_refuse_a BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION public.zz_audit_refuse_a();`);
    const counts = async () =>
      (
        await owner<[{ links: number; live: string; perms: number; shares: number }]>`
          SELECT (SELECT count(*)::int FROM teacher_student_links WHERE student_id = ${f.child}) AS links,
                 (SELECT status FROM teacher_student_links WHERE id = ${live}) AS live,
                 (SELECT count(*)::int FROM meeting_link_permissions WHERE student_id = ${f.child}) AS perms,
                 (SELECT count(*)::int FROM resource_shares WHERE student_id = ${f.child}) AS shares`
      )[0];
    const attempt = (type: string, run: (tx: Pg) => PromiseLike<unknown>) =>
      rt
        .begin(async (tx) => {
          await tx.unsafe(`SET LOCAL zz.refuse_a = '${type}'`);
          await run(tx as unknown as Pg);
        })
        .then(
          () => 'committed',
          () => 'rolled back',
        );
    const t2 = (await teacher()).id;
    const steps: Array<[string, (tx: Pg) => PromiseLike<unknown>]> = [
      [
        'MEETING_LINKS_ALLOWED',
        (tx) => tx`SELECT aa_security.meeting_permission_grant(${f.token}, ${t.id}, ${f.child}, ${now()})`,
      ],
      ['RESOURCE_SHARED', (tx) => tx`SELECT aa_security.resource_share(${t.token}, ${res}, ${f.child}, ${now()})`],
      [
        'LINK_REQUEST_SENT',
        (tx) =>
          tx`SELECT aa_security.link_request_create(${f.token}, ${t2}, ${f.child}, ${['maths']}, 'parent_added', 'requested', 14, NULL, 'email', ${now()})`,
      ],
      ['TEACHER_LINK_REMOVED', (tx) => tx`SELECT aa_security.link_end_by_parent(${f.token}, ${live}, ${now()})`],
    ];
    try {
      const before = await counts();
      for (const [type, run] of steps) {
        const since = await mark();
        expect(await attempt(type, run)).toBe('rolled back');
        expect(await counts()).toEqual(before); // no partial change
        expect(await business(since)).toEqual([]);
      }
      // The retry, with the audit insert working again: each change once, each row once.
      await owner.unsafe(
        `DROP TRIGGER zz_audit_refuse_a ON public.audit_events; DROP FUNCTION public.zz_audit_refuse_a();`,
      );
      const since = await mark();
      for (const [type, run] of steps) expect(await attempt(type, run), type).toBe('committed');
      expect((await business(since)).map((r) => r.event_type)).toEqual(steps.map(([type]) => type));
      expect(await counts()).toEqual({ links: 2, live: 'removed', perms: 1, shares: 1 });
    } finally {
      await owner.unsafe(`DROP TRIGGER IF EXISTS zz_audit_refuse_a ON public.audit_events;
                          DROP FUNCTION IF EXISTS public.zz_audit_refuse_a();`);
    }
  });

  it('SB-A07 audit restrictions intact: the runtime cannot alter or delete the rows the functions write', async () => {
    const f = await family();
    const t = await teacher();
    const since = await mark();
    await request(f, t.id);
    const [row] = await business(since);
    expect(row?.event_type).toBe('LINK_REQUEST_SENT');
    expect(await code(rt`UPDATE audit_events SET actor_id = NULL WHERE occurred_at >= ${since}`)).toBe('42501');
    expect(await code(rt`DELETE FROM audit_events WHERE occurred_at >= ${since}`)).toBe('42501');
    expect(
      await code(rt`SELECT aa_security.audit('LINK_REQUEST_SENT', 'success', ${f.parent}, NULL, NULL, now())`),
    ).toBe('42501');
    // Recorded residual (R-9b): the runtime keeps INSERT on audit_events for the application's own events, so it could
    // add an extra row; it cannot change or remove a row a protected function wrote.
    const [{ can }] = await owner<
      [{ can: boolean }]
    >`SELECT has_table_privilege('aa_runtime', 'public.audit_events', 'INSERT') AS can`;
    expect(can).toBe(true);
  });
});

describe('DB-ROLE-3 Stage B migration 0046 rollback (draft)', () => {
  it('SB-RB01 the rollback restores the pre-0046 catalog exactly; re-applying 0046 restores Stage B', async () => {
    const catalog = () =>
      owner<{ sig: string; body: string; rt: boolean }[]>`
        SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS body,
               has_function_privilege('aa_runtime', p.oid, 'EXECUTE') AS rt
        FROM pg_proc p WHERE p.pronamespace = 'aa_security'::regnamespace ORDER BY 1`;
    const forward = await readFile('db/migrations/0046_dbrole3_stage_b_actor_functions.sql', 'utf8');
    const [{ checksum }] = await owner<[{ checksum: string }]>`
      SELECT checksum FROM schema_migrations WHERE name = '0046_dbrole3_stage_b_actor_functions.sql'`;
    const withB = await catalog();
    // Reference: a fresh database migrated to 0045 only.
    const ref = `aa_dbrole3b_ref_${uniq()}`;
    await admin.unsafe(`CREATE DATABASE ${ref}`);
    const u = new URL(inject('databaseUrl'));
    u.pathname = `/${ref}`;
    const r = pg(u.toString(), { max: 1, onnotice: () => {} });
    try {
      const { mkdtemp, readdir, copyFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const dir = await mkdtemp(`${tmpdir()}/aa-mig-`);
      for (const n of await readdir('db/migrations'))
        if (n < '0046') await copyFile(`db/migrations/${n}`, `${dir}/${n}`);
      await migrate(r, { dir: `${dir}/` });
      await applyF2IfOn(r, ref);
      await r.unsafe(await readFile('db/drafts/dbrole2c_lock_only.PROPOSED.sql', 'utf8')); // as in this database
      const expected = await r<{ sig: string; body: string; rt: boolean }[]>`
        SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS body,
               has_function_privilege('aa_runtime', p.oid, 'EXECUTE') AS rt
        FROM pg_proc p WHERE p.pronamespace = 'aa_security'::regnamespace ORDER BY 1`;
      await owner.begin(async (tx) =>
        tx.unsafe(await readFile('db/drafts/0046_dbrole3_stageB_rollback.PROPOSED.sql', 'utf8')),
      );
      expect(await catalog()).toEqual(expected);
      await owner.begin(async (tx) => {
        await tx.unsafe(forward);
        await tx`INSERT INTO schema_migrations (name, checksum) VALUES ('0046_dbrole3_stage_b_actor_functions.sql', ${checksum})`;
      });
      expect(await catalog()).toEqual(withB);
    } finally {
      await r.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${ref} WITH (FORCE)`);
    }
  });
});
