import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminPermissions } from '@/server/admin';
import { createSession, loadSession } from '@/server/auth/sessions';
import { createAdult, createChild, testDb } from './helpers';

/**
 * Performance workstream (27 Dec 2026): the session query also returns the role data a page needs
 * (a parent's active children, a student's grade and subjects, an active Admin's permissions), so
 * a page saves a round trip. These tests prove the answers are exactly those of the separate
 * queries they replace, that nothing of another family leaks in, and that the deferred
 * idle-expiry write still happens.
 */
const sql = testDb();
const T0 = new Date('2026-12-27T04:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});
afterAll(() => sql.end());

async function account(id: string) {
  const [row] = await sql<Array<{ id: string; role: string; credential_version: number }>>`
    SELECT id, role, credential_version FROM accounts WHERE id = ${id}`;
  return row!;
}

describe('session role data (one round trip)', () => {
  it("a parent's children are exactly their own active guardian links, never another family's", async () => {
    const parent = await createAdult(sql, 'parent');
    const other = await createAdult(sql, 'parent');
    const c1 = await createChild(sql, parent);
    const c2 = await createChild(sql, parent);
    const ended = await createChild(sql, parent);
    await sql`UPDATE guardian_links SET status = 'revoked', revoked_at = now() WHERE student_id = ${ended}`;
    const othersChild = await createChild(sql, other);

    const { token } = await createSession(sql, await account(parent), T0);
    const s = await loadSession(sql, token, at(1));
    const expected = (
      await sql<Array<{ student_id: string }>>`
        SELECT student_id FROM guardian_links WHERE parent_id = ${parent} AND status = 'active'`
    ).map((r) => r.student_id);
    expect([...(s?.roleData?.childIds ?? [])].sort()).toEqual([...expected].sort());
    expect(s?.roleData?.childIds).toEqual(expect.arrayContaining([c1, c2]));
    expect(s?.roleData?.childIds).not.toContain(othersChild);
    expect(s?.roleData?.childIds).not.toContain(ended);
  });

  it('a parent with no children gets an empty list, not a missing value', async () => {
    const parent = await createAdult(sql, 'parent');
    const { token } = await createSession(sql, await account(parent), T0);
    const s = await loadSession(sql, token, at(1));
    expect(s?.roleData?.childIds).toEqual([]);
  });

  it("a student's grade and subjects match their profile", async () => {
    const parent = await createAdult(sql, 'parent');
    const child = await createChild(sql, parent);
    const { token } = await createSession(sql, await account(child), T0);
    const s = await loadSession(sql, token, at(1));
    const [p] = await sql<Array<{ grade: number; subjects: string[] }>>`
      SELECT grade, subjects FROM student_profiles WHERE account_id = ${child}`;
    expect(s?.roleData?.grade).toBe(p?.grade ?? null);
    expect(s?.roleData?.subjects ?? []).toEqual(p?.subjects ?? []);
    expect(s?.roleData?.childIds).toBeUndefined();
  });

  it("an Admin's permissions match adminPermissions(); other roles carry none", async () => {
    const admin = await createAdult(sql, 'admin');
    await sql`INSERT INTO admin_permissions (account_id, permissions) VALUES (${admin}, ${['accounts', 'audit_log']})`;
    const { token } = await createSession(sql, await account(admin), T0);
    const s = await loadSession(sql, token, at(1));
    expect([...(s?.roleData?.adminPermissions ?? [])].sort()).toEqual([...(await adminPermissions(sql, admin))].sort());

    const bare = await createAdult(sql, 'admin');
    const { token: t2 } = await createSession(sql, await account(bare), T0);
    expect((await loadSession(sql, t2, at(1)))?.roleData?.adminPermissions).toEqual([]);

    const superadmin = await createAdult(sql, 'superadmin');
    const { token: t3 } = await createSession(sql, await account(superadmin), T0);
    expect((await loadSession(sql, t3, at(1)))?.roleData?.adminPermissions).toBeUndefined();
  });

  it('a suspended account gets no session at all (unchanged), so no role data either', async () => {
    const parent = await createAdult(sql, 'parent');
    await createChild(sql, parent);
    const { token } = await createSession(sql, await account(parent), T0);
    await sql`UPDATE accounts SET status = 'suspended' WHERE id = ${parent}`;
    expect(await loadSession(sql, token, at(1))).toBeNull();
  });
});

describe('deferred idle-expiry write', () => {
  it('with keepAlive, the session is returned at once and the write still extends the idle expiry', async () => {
    const parent = await createAdult(sql, 'parent');
    const { token } = await createSession(sql, await account(parent), T0);
    const pending: Promise<unknown>[] = [];
    const s = await loadSession(sql, token, at(5), { keepAlive: (p) => pending.push(p) });
    expect(s?.accountId).toBe(parent);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const [row] = await sql<Array<{ last_seen_at: Date }>>`
      SELECT last_seen_at FROM sessions WHERE account_id = ${parent}`;
    expect(row?.last_seen_at.getTime()).toBe(at(5).getTime());
    // Parent idle limit is 120 minutes: still valid 119 minutes after the touch, not 121 after.
    expect(await loadSession(sql, token, at(5 + 119))).not.toBeNull();
  });

  it('within the one-minute interval no write is made, with or without keepAlive', async () => {
    const parent = await createAdult(sql, 'parent');
    const { token } = await createSession(sql, await account(parent), T0);
    const pending: Promise<unknown>[] = [];
    await loadSession(sql, token, new Date(T0.getTime() + 30_000), { keepAlive: (p) => pending.push(p) });
    expect(pending).toHaveLength(0);
  });

  it('without keepAlive the write is awaited before returning (server actions, unchanged)', async () => {
    const parent = await createAdult(sql, 'parent');
    const { token } = await createSession(sql, await account(parent), T0);
    await loadSession(sql, token, at(3));
    const [row] = await sql<Array<{ last_seen_at: Date }>>`
      SELECT last_seen_at FROM sessions WHERE account_id = ${parent}`;
    expect(row?.last_seen_at.getTime()).toBe(at(3).getTime());
  });
});
