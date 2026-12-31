import 'server-only';
import type { Db, Sql } from '@/server/db/client';
import { newToken } from './tokens';

/**
 * Server-side sessions (G1-08 §3.2, migration 0001 `sessions`). The cookie holds a random
 * token; the database stores only its SHA-256. Sessions can be revoked at once, and a session
 * stops working when the account's credential version changes (password reset) or the account
 * is no longer active.
 *
 * DB-ROLE-2 (migration 0042): every read and write of `sessions` goes through the protected
 * functions in schema `aa_security`, which take the raw cookie token and hash it in the database.
 * The application never reads `id_hash` and never writes the table directly.
 */
export const SESSION_COOKIE = 'aa_session';

/** Idle and absolute lifetimes in minutes. Children: as approved in OC-35 (G1-08 §3.2). */
export const SESSION_POLICY: Record<string, { idleMinutes: number; absoluteMinutes: number }> = {
  student: { idleMinutes: 60, absoluteMinutes: 12 * 60 },
  parent: { idleMinutes: 120, absoluteMinutes: 12 * 60 },
  teacher: { idleMinutes: 120, absoluteMinutes: 12 * 60 },
  admin: { idleMinutes: 30, absoluteMinutes: 8 * 60 },
  superadmin: { idleMinutes: 30, absoluteMinutes: 8 * 60 },
};

/** Activity extends the idle expiry at most once a minute, to avoid a write on every request. */
const TOUCH_INTERVAL_MS = 60_000;

const minutes = (n: number) => n * 60_000;

export interface SessionAccount {
  id: string;
  role: string;
  credential_version: number;
}

export interface ActiveSession {
  accountId: string;
  role: string;
  /** 'active', or 'pending_approval' for a teacher who may see only their status page (OC-38). */
  status: 'active' | 'pending_approval';
  displayName: string;
  timeZone: string;
  createdAt: Date;
  reauthenticatedAt: Date;
  mfaVerifiedAt: Date | null;
  /**
   * Role data read in the same query as the session (performance, 27 Dec 2026), so a page needs
   * no second round trip: a parent's active children, a student's grade and subjects, an active
   * Admin's permissions. Same rules as the separate queries they replace.
   */
  roleData?: {
    childIds?: string[];
    grade?: number | null;
    subjects?: string[] | null;
    adminPermissions?: string[];
  };
}

export interface LoadSessionOptions {
  /**
   * Called with the idle-expiry "touch" write instead of waiting for it, so the page does not wait
   * for a write that only extends the idle expiry. The caller keeps the request alive until it ends
   * (Next.js `after`). Without it, the write is awaited as before.
   */
  keepAlive?: (pending: Promise<unknown>) => void;
}

function policyFor(role: string) {
  const policy = SESSION_POLICY[role];
  if (!policy) throw new Error(`No session policy for role ${role}`);
  return policy;
}

/** Starts a session and returns the token for the cookie. Call only after a successful sign-in. */
export async function createSession(
  sql: Sql,
  account: SessionAccount,
  now: Date = new Date(),
): Promise<{ token: string; absoluteExpiresAt: Date }> {
  policyFor(account.role); // an unknown role is a programming error, as before
  const token = newToken();
  // The database copies the account's current credential version and applies the same role policy.
  // rev 3: the database also writes the sign-in audit row (SIGN_IN for adults, CHILD_LOGIN_SUCCEEDED for children).
  const method = account.role === 'student' ? 'child' : 'email';
  const [row] = await sql<Array<{ abs: Date }>>`
    SELECT aa_security.session_create(${token}, ${account.id}, ${method}, ${now}) AS abs`;
  return { token, absoluteExpiresAt: row!.abs };
}

/**
 * Returns the active session for a cookie token, or null. Expired, revoked or stale sessions
 * (password changed, account no longer active) are never returned.
 */
export async function loadSession(
  sql: Sql,
  token: string | undefined,
  now: Date = new Date(),
  options: LoadSessionOptions = {},
): Promise<ActiveSession | null> {
  if (!token || token.length > 200) return null;
  const rows = await sql<
    Array<{
      account_id: string;
      role: string;
      status: 'active' | 'pending_approval';
      display_name: string;
      time_zone: string;
      created_at: Date;
      last_seen_at: Date;
      absolute_expires_at: Date;
      reauthenticated_at: Date;
      mfa_verified_at: Date | null;
      child_ids: string[] | null;
      grade: number | null;
      subjects: string[] | null;
      admin_permissions: string[] | null;
    }>
  >`
    SELECT s.account_id, a.role, a.status, a.display_name, a.time_zone, s.created_at, s.last_seen_at,
           s.absolute_expires_at, s.reauthenticated_at, s.mfa_verified_at,
           CASE WHEN a.role = 'parent' THEN ARRAY(
             SELECT g.student_id FROM guardian_links g WHERE g.parent_id = a.id AND g.status = 'active') END AS child_ids,
           sp.grade, sp.subjects,
           CASE WHEN a.role = 'admin' AND a.status = 'active' THEN ap.permissions END AS admin_permissions
    FROM aa_security.session_lookup(${token}, ${now}) s JOIN accounts a ON a.id = s.account_id
    LEFT JOIN student_profiles sp ON sp.account_id = a.id AND a.role = 'student'
    LEFT JOIN admin_permissions ap ON ap.account_id = a.id AND a.role = 'admin'
    -- session_lookup applies: not revoked, inside both expiries, current credential version.
    WHERE (a.status = 'active' OR (a.status = 'pending_approval' AND a.role = 'teacher'))
      -- OC-72 (1): a child's session ends when no parent of theirs has an active account.
      AND (a.role <> 'student' OR EXISTS (
        SELECT 1 FROM guardian_links g JOIN accounts p ON p.id = g.parent_id
        WHERE g.student_id = a.id AND g.status = 'active' AND p.status = 'active'))`;
  const row = rows[0];
  if (!row) return null;

  if (now.getTime() - row.last_seen_at.getTime() >= TOUCH_INTERVAL_MS) {
    // The database extends the idle expiry by the role's policy, never past the absolute expiry.
    const touch = sql`SELECT aa_security.session_touch(${token}, ${now})`;
    if (options.keepAlive) {
      // Started now, finished after the response; a failure only means the idle expiry is not extended.
      options.keepAlive(
        Promise.resolve(touch).catch((error: Error) => console.error('Session touch failed.', error.message)),
      );
    } else {
      await touch;
    }
  }
  return {
    accountId: row.account_id,
    role: row.role,
    status: row.status,
    displayName: row.display_name,
    timeZone: row.time_zone,
    createdAt: row.created_at,
    reauthenticatedAt: row.reauthenticated_at,
    mfaVerifiedAt: row.mfa_verified_at,
    roleData: {
      ...(row.role === 'parent' ? { childIds: row.child_ids ?? [] } : {}),
      ...(row.role === 'student' ? { grade: row.grade, subjects: row.subjects } : {}),
      ...(row.role === 'admin' ? { adminPermissions: row.admin_permissions ?? [] } : {}),
    },
  };
}

/** Signs out one session (the cookie's). */
export async function revokeSession(sql: Sql, token: string, now: Date = new Date()): Promise<void> {
  await sql`SELECT aa_security.session_revoke(${token}, ${now})`;
}

/**
 * "Sign out everywhere" for the session's own account (§3.4 step 5c). DB-ROLE-3 Stage B (R-8): the database resolves
 * the account from the raw session token and writes SESSIONS_REVOKED {reason, count}; the runtime can no longer sign
 * an arbitrary account out (password changes, pauses and Admin deactivations end sessions inside their own audited
 * protected functions).
 */
export async function signOutEverywhere(sql: Db, token: string, now: Date = new Date()): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`SELECT aa_security.session_revoke_own_all(${token}, ${now}) AS n`;
  return row!.n;
}

/** Records a successful password re-entry, for step-up checks (G1-08 §3.4 step 3). */
export async function markReauthenticated(sql: Sql, token: string, now: Date = new Date()): Promise<void> {
  await sql`SELECT aa_security.session_reauth(${token}, true, ${now})`;
}

/** Wrong password entries allowed at a step-up prompt before the session is signed out (§3.4 step 3). */
export const REAUTH_MAX_FAILURES = 5;

/**
 * Counts a wrong password at a step-up prompt. Returns true when this was the last allowed
 * try, in which case the session has been revoked.
 */
export async function recordReauthFailure(sql: Sql, token: string, now: Date = new Date()): Promise<boolean> {
  // The database signs the session out at the fifth wrong entry (REAUTH_MAX_FAILURES).
  const [row] = await sql<Array<{ n: number | null }>>`SELECT aa_security.session_reauth(${token}, false, ${now}) AS n`;
  return row?.n == null || row.n >= REAUTH_MAX_FAILURES;
}

/** Records a correct step-up password and resets the counter. */
export async function recordReauthSuccess(sql: Sql, token: string, now: Date = new Date()): Promise<void> {
  await sql`SELECT aa_security.session_reauth(${token}, true, ${now})`;
}

/** True when the session confirmed the password within the last `withinMinutes` (default 5). */
export function recentlyReauthenticated(session: ActiveSession, now: Date = new Date(), withinMinutes = 5): boolean {
  return now.getTime() - session.reauthenticatedAt.getTime() <= minutes(withinMinutes);
}
