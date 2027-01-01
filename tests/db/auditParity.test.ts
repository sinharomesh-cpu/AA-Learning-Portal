import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createAdmin, setAccountActive, updateAccount, updateAdmin } from '@/server/admin';
import { changePassword, confirmEmail, setPasswordWithToken, signUp } from '@/server/auth/accounts';
import { createSession } from '@/server/auth/sessions';
import { createAdult, privilegedActor, testDb, uniq } from './helpers';

/**
 * DB-ROLE-2 rev 3 audit parity (AU-APP): through the application, each security event is recorded exactly
 * once (the database writes it; the application no longer does), with the same type, outcome, actor,
 * subject and detail keys as before rev 3. A duplicate (both wrote) or a gap (neither wrote) fails here.
 */
const sql = testDb();
const T0 = new Date('2026-10-16T06:00:00Z');
const BASE = 'http://aa.test';
const PASS = ['a brand new', 'family phrase'].join(' ');
const PASS2 = ['another', 'long phrase'].join(' ');
beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});
afterAll(() => sql.end());
const email = (t: string) => `${t}-${uniq()}@example.com`;
let ipSeq = Math.floor(Math.random() * 30_000);
const ip = () => `198.19.${((ipSeq += 1) >> 8) & 255}.${ipSeq & 255}`;

type Row = {
  event_type: string;
  outcome: string;
  actor_id: string | null;
  subject_id: string | null;
  details: Record<string, unknown>;
};
const events = (subject: string, type?: string) =>
  sql<Row[]>`SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events
             WHERE subject_id = ${subject} AND (${type ?? null}::text IS NULL OR event_type = ${type ?? null}) ORDER BY id`;
const tokenFor = async (to: string) => {
  const [m] = await sql<Array<{ payload: { link: string } }>>`
    SELECT payload FROM email_outbox WHERE to_address = ${to} ORDER BY created_at DESC, id DESC LIMIT 1`;
  return new URL(m!.payload.link).searchParams.get('token')!;
};

describe('AU-APP audit parity through the application', () => {
  it('AU-APP-01 sign-up, confirmation, sign-in, password change: one row each, as before', async () => {
    const to = email('par');
    const r = await signUp(
      sql,
      {
        role: 'parent',
        name: 'P',
        email: to,
        password: PASS,
        timeZone: 'UTC',
        acceptedPrivacy: true,
        baseUrl: BASE,
        ip: ip(),
      },
      T0,
    );
    expect(r.ok).toBe(true);
    const [row] = await sql<Array<{ id: string }>>`SELECT id FROM accounts WHERE email = ${to}`;
    const id = row!.id;
    expect(await events(id!)).toEqual([
      { event_type: 'SIGN_UP', outcome: 'success', actor_id: null, subject_id: id, details: { role: 'parent' } },
    ]);
    expect((await confirmEmail(sql, await tokenFor(to), T0)).ok).toBe(true);
    expect(await events(id!, 'EMAIL_CONFIRMED')).toEqual([
      { event_type: 'EMAIL_CONFIRMED', outcome: 'success', actor_id: null, subject_id: id, details: {} },
    ]);
    await createSession(sql, { id: id!, role: 'parent', credential_version: 1 }, T0);
    expect(await events(id!, 'SIGN_IN')).toEqual([
      { event_type: 'SIGN_IN', outcome: 'success', actor_id: id, subject_id: id, details: { method: 'email' } },
    ]);
    expect(await changePassword(sql, { accountId: id!, currentPassword: PASS, newPassword: PASS2 }, T0)).toEqual({
      ok: true,
    });
    expect(await events(id!, 'PASSWORD_CHANGE')).toEqual([
      { event_type: 'PASSWORD_CHANGE', outcome: 'success', actor_id: id, subject_id: id, details: {} },
    ]);
    // A wrong current password is still recorded by the application (no database call is made).
    await changePassword(sql, { accountId: id!, currentPassword: 'wrong', newPassword: PASS }, T0); // pragma: allowlist secret (test value)
    expect((await events(id!, 'PASSWORD_CHANGE')).map((e) => e.outcome)).toEqual(['success', 'failure']);
  });

  it('AU-APP-02 Admin flows: create, update, account create, edit, deactivate, reactivate, password set', async () => {
    const owner = await createAdult(sql, 'superadmin');
    const sa = await privilegedActor(sql, owner);
    const adminEmail = email('adm');
    const created = await createAdmin(
      sql,
      sa,
      { name: 'A', email: adminEmail, permissions: ['accounts'], baseUrl: BASE },
      T0,
    );
    if (!created.ok) throw new Error('createAdmin');
    expect(await events(created.adminId)).toEqual([
      {
        event_type: 'ADMIN_CREATED',
        outcome: 'success',
        actor_id: owner,
        subject_id: created.adminId,
        details: { permissions: 'accounts' },
      },
    ]);
    await updateAdmin(sql, sa, created.adminId, { permissions: ['accounts', 'audit_log'], active: true }, T0);
    expect(await events(created.adminId, 'ADMIN_UPDATED')).toEqual([
      {
        event_type: 'ADMIN_UPDATED',
        outcome: 'success',
        actor_id: owner,
        subject_id: created.adminId,
        details: { permissions: 'accounts,audit_log', status: 'active' },
      },
    ]);
    // The Admin sets a password through the invitation link: PASSWORD_SET {via}.
    expect(
      (
        await setPasswordWithToken(
          sql,
          { token: await tokenFor(adminEmail), purpose: 'set_password', password: PASS },
          T0,
        )
      ).ok,
    ).toBe(true);
    expect(await events(created.adminId, 'PASSWORD_SET')).toEqual([
      {
        event_type: 'PASSWORD_SET',
        outcome: 'success',
        actor_id: created.adminId,
        subject_id: created.adminId,
        details: { via: 'set_password' },
      },
    ]);
    const adm = await privilegedActor(sql, created.adminId);
    const acct = await createAccount(sql, adm, { role: 'parent', name: 'Q', email: email('q'), baseUrl: BASE }, T0);
    if (!acct.ok) throw new Error('createAccount');
    await updateAccount(sql, adm, acct.accountId, { name: 'Q2', email: email('q2') }, T0);
    await setAccountActive(sql, adm, acct.accountId, { active: false, reason: 'Test reason' }, T0);
    await setAccountActive(sql, adm, acct.accountId, { active: true, reason: '' }, T0);
    expect(await events(acct.accountId)).toEqual([
      {
        event_type: 'ACCOUNT_CREATED',
        outcome: 'success',
        actor_id: created.adminId,
        subject_id: acct.accountId,
        details: { role: 'parent' },
      },
      {
        event_type: 'ACCOUNT_UPDATED',
        outcome: 'success',
        actor_id: created.adminId,
        subject_id: acct.accountId,
        details: { changed: 'name,email' },
      },
      {
        event_type: 'ACCOUNT_DEACTIVATED',
        outcome: 'success',
        actor_id: created.adminId,
        subject_id: acct.accountId,
        details: { role: 'parent' },
      },
      {
        event_type: 'ACCOUNT_REACTIVATED',
        outcome: 'success',
        actor_id: created.adminId,
        subject_id: acct.accountId,
        details: { status: 'active' },
      },
    ]);
  });
});
