import 'server-only';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { generateURI } from 'otplib';
import QRCode from 'qrcode';
import { brand } from '@/config/brand';
import type { Db, Sql } from '@/server/db/client';
import { writeAudit } from './audit';

/**
 * Second factor for the Super Admin (and, from WP2-5b, Admins): OC-21, OC-50, board M-26/66.
 *
 * - Time-based 6-digit codes from an authenticator app (RFC 6238). The secret is shown only at enrolment.
 * - A code can be used once (the last accepted time step is stored).
 * - Ten one-time recovery codes, stored only as keyed hashes and shown once.
 * - Five wrong codes in a session sign the person out. Every outcome is audited.
 *
 * DB-ROLE-2 (migration 0042): codes are checked, secrets sealed and recovery codes issued and redeemed in the
 * database (schema aa_security), keyed by the raw session token. The application never reads a secret or a
 * code hash, and cannot mark a session verified itself. Ten wrong codes for one account in 15 minutes also
 * sign the session out (per-account limit, so new sessions do not allow guessing).
 */
export const RECOVERY_CODE_COUNT = 10;
export const MFA_MAX_FAILURES = 5;
/** How recent a code check must be for security changes (new codes, new authenticator). */
export const MFA_RECENT_MINUTES = 10;
function secretKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32)
    throw new Error('AUTH_SECRET must be set to at least 32 characters.');
  return Buffer.from(hkdfSync('sha256', secret, 'aa-pro', 'mfa-secret-v1', 32));
}

/**
 * Legacy format (before migration 0042): AES-256-GCM with a key derived from AUTH_SECRET. Kept only for the
 * one-time re-sealing procedure (DB-ROLE-2 §4.10, separate PO approval); the application no longer uses it.
 */
export function encryptSecret(plain: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decryptSecret(stored: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), stored.subarray(0, 12));
  decipher.setAuthTag(stored.subarray(12, 28));
  return Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]).toString('utf8');
}

// ------------------------------------------------------------------ helpers

const RFC4648 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // pragma: allowlist secret (base32 alphabet, not a secret)

/** Base32 (RFC 4648, no padding), as authenticator apps expect the secret. */
export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += RFC4648[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += RFC4648[(value << (5 - bits)) & 31];
  return out;
}

async function enrolmentFor(email: string, raw: Buffer): Promise<Enrolment> {
  const secret = base32(raw);
  const uri = generateURI({ issuer: brand.productName, label: email, secret });
  const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { secret, uri, qrSvg };
}

/** The session an MFA operation acts for: the raw cookie token, and its account for audit records. */
export interface MfaSession {
  accountId: string;
  sessionToken: string;
}

// ------------------------------------------------------------------ recovery codes

/**
 * Replaces every recovery code with a fresh set and returns them once. The database requires a code check in
 * the last MFA_RECENT_MINUTES for this session.
 */
export async function replaceRecoveryCodes(sql: Db, session: MfaSession, now: Date = new Date()): Promise<string[]> {
  const [row] = await sql<Array<{ codes: string[] }>>`
    SELECT aa_security.recovery_codes_issue(${session.sessionToken}, ${now}) AS codes`;
  await writeAudit(
    sql,
    { type: 'RECOVERY_CODES_CREATED', outcome: 'success', actorId: session.accountId, subjectId: session.accountId },
    now,
  );
  return row!.codes;
}

export async function recoveryCodesLeft(sql: Db, accountId: string): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM recovery_codes WHERE account_id = ${accountId} AND used_at IS NULL`;
  return row?.n ?? 0;
}

// ------------------------------------------------------------------ state

export interface MfaState {
  enrolled: boolean;
}

export async function mfaState(sql: Db, accountId: string): Promise<MfaState> {
  const [row] = await sql<Array<{ confirmed_at: Date | null }>>`
    SELECT confirmed_at FROM mfa_factors WHERE account_id = ${accountId}`;
  return { enrolled: Boolean(row?.confirmed_at) };
}

// ------------------------------------------------------------------ enrolment

export interface Enrolment {
  /** Base32 secret for typing into the app by hand. */
  secret: string;
  uri: string;
  qrSvg: string;
}

/**
 * Starts (or restarts) enrolment for the session's account when it has no confirmed factor. A new secret
 * replaces any unconfirmed one; the database generates and seals it.
 */
export async function startEnrolment(
  sql: Db,
  account: { id: string; email: string; sessionToken: string },
  now: Date = new Date(),
): Promise<Enrolment | null> {
  if ((await mfaState(sql, account.id)).enrolled) return null;
  const [row] = await sql<Array<{ secret: Buffer | null }>>`
    SELECT aa_security.mfa_enrol_start(${account.sessionToken}, ${now}) AS secret`;
  return row?.secret ? enrolmentFor(account.email, row.secret) : null;
}

/** Re-shows the pending enrolment (after a wrong code) without changing the secret. */
export async function pendingEnrolment(
  sql: Db,
  account: { id: string; email: string; sessionToken: string },
  now: Date = new Date(),
): Promise<Enrolment | null> {
  const [row] = await sql<Array<{ secret: Buffer | null }>>`
    SELECT aa_security.mfa_pending_secret(${account.sessionToken}, ${now}) AS secret`;
  return row?.secret ? enrolmentFor(account.email, row.secret) : null;
}

export type CodeResult = { ok: true } | { ok: false; reason: 'wrong_code' } | { ok: false; reason: 'signed_out' };

type CodeFailure = Exclude<CodeResult, { ok: true }>;

/** Audits a wrong code; the database has already counted it (and signed the session out at the limit). */
async function failure(sql: Db, accountId: string, type: string, outcome: string, now: Date): Promise<CodeFailure> {
  const signedOut = outcome === 'signed_out';
  await writeAudit(
    sql,
    { type, outcome: 'failure', actorId: accountId, subjectId: accountId, details: { signedOut } },
    now,
  );
  return signedOut ? { ok: false, reason: 'signed_out' } : { ok: false, reason: 'wrong_code' };
}

async function check(sql: Db, token: string, code: string, enrolment: boolean, now: Date): Promise<string> {
  const [row] = await sql<Array<{ r: string }>>`
    SELECT aa_security.mfa_check(${token}, ${code}, ${enrolment}, ${now}) AS r`;
  return row!.r;
}

/** Confirms enrolment with the first code; returns the recovery codes once. */
export async function confirmEnrolment(
  sql: Sql,
  input: { accountId: string; sessionToken: string; code: string },
  now: Date = new Date(),
): Promise<{ ok: true; recoveryCodes: string[] } | CodeFailure> {
  return sql.begin(async (tx) => {
    const r = await check(tx, input.sessionToken, input.code, true, now);
    if (r !== 'ok') return failure(tx, input.accountId, 'MFA_ENROL_FAILED', r, now);
    await writeAudit(
      tx,
      { type: 'MFA_ENROLLED', outcome: 'success', actorId: input.accountId, subjectId: input.accountId },
      now,
    );
    const recoveryCodes = await replaceRecoveryCodes(tx, input, now);
    return { ok: true as const, recoveryCodes };
  });
}

/** M-26: checks the code after the password. */
export async function verifyMfaCode(
  sql: Sql,
  input: { accountId: string; sessionToken: string; code: string },
  now: Date = new Date(),
): Promise<CodeResult> {
  return sql.begin(async (tx) => {
    const r = await check(tx, input.sessionToken, input.code, false, now);
    if (r !== 'ok') return failure(tx, input.accountId, 'MFA_FAILED', r, now);
    await writeAudit(
      tx,
      { type: 'MFA_SUCCEEDED', outcome: 'success', actorId: input.accountId, subjectId: input.accountId },
      now,
    );
    return { ok: true as const };
  });
}

/** Signs in with a one-time recovery code instead of the app (OC-50). */
export async function redeemRecoveryCode(
  sql: Sql,
  input: { accountId: string; sessionToken: string; code: string },
  now: Date = new Date(),
): Promise<{ ok: true; remaining: number } | CodeFailure> {
  return sql.begin(async (tx) => {
    const [row] = await tx<Array<{ r: string }>>`
      SELECT aa_security.mfa_redeem_recovery(${input.sessionToken}, ${input.code}, ${now}) AS r`;
    if (row!.r !== 'ok') return failure(tx, input.accountId, 'RECOVERY_CODE_FAILED', row!.r, now);
    const remaining = await recoveryCodesLeft(tx, input.accountId);
    await writeAudit(
      tx,
      {
        type: 'RECOVERY_CODE_USED',
        outcome: 'success',
        actorId: input.accountId,
        subjectId: input.accountId,
        details: { remaining },
      },
      now,
    );
    return { ok: true as const, remaining };
  });
}

/** True when this session passed a code check within the last MFA_RECENT_MINUTES. */
export function mfaRecent(mfaVerifiedAt: Date | null, now: Date = new Date()): boolean {
  return Boolean(mfaVerifiedAt && now.getTime() - mfaVerifiedAt.getTime() <= MFA_RECENT_MINUTES * 60_000);
}

/**
 * Removes the session account's own authenticator so a new one can be set up (for example after a lost phone
 * and a recovery-code sign-in). The database requires a recent code check. Every session of the account must
 * pass the new set-up before using the admin pages again.
 */
export async function resetAuthenticator(sql: Sql, session: MfaSession, now: Date = new Date()): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT aa_security.mfa_reset_own(${session.sessionToken}, ${now})`;
    await writeAudit(
      tx,
      { type: 'MFA_RESET', outcome: 'success', actorId: session.accountId, subjectId: session.accountId },
      now,
    );
  });
}
