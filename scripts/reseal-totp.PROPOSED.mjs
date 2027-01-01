#!/usr/bin/env node
// PROPOSED, NOT AUTHORISED (DB-ROLE-2 §4.10, PO-06): one-time re-sealing of existing authenticator secrets from the
// legacy application-key format (AES-256-GCM, key derived from AUTH_SECRET) to the database-key format
// (aa_security.seal, owner-only key). Running it on any shared database needs the PO's separate written approval.
//
// Steps, each a separate invocation so every step can be checked and approved:
//   inventory  count factors and report their account ids and format (no secrets)
//   stage      add the staging column, decrypt each legacy secret in this process, seal it in the database, verify
//              unseal(sealed) = plaintext; secret_enc is not touched
//   verify     for every staged factor, compare this process's TOTP for the current step with aa_security.totp
//   switch     one transaction: secret_enc_legacy <- secret_enc, secret_enc <- secret_sealed (second approval point)
//   rollback   one transaction: secret_enc <- secret_enc_legacy (only while the legacy column exists)
//
// Inputs (environment only): RESEAL_DATABASE_URL (the OWNER credential), AUTH_SECRET (the deployment's value) and
// RESEAL_CONFIRM, which must equal the step name. Output: counts, account ids, pass/fail per factor and timestamps.
// It never prints a secret, a code, a key, a connection string or a host name.
import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import postgres from 'postgres';

const RFC4648 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // pragma: allowlist secret (base32 alphabet, not a secret)
export function base32Decode(text) {
  const clean = text.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = RFC4648.indexOf(ch);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function legacyKey(authSecret) {
  if (!authSecret || Buffer.byteLength(authSecret, 'utf8') < 32) throw new Error('AUTH_SECRET missing or too short');
  return Buffer.from(hkdfSync('sha256', authSecret, 'aa-pro', 'mfa-secret-v1', 32));
}
/** Legacy format: iv(12) | tag(16) | AES-256-GCM(base32 secret). Returns the raw secret bytes. */
export function legacyDecrypt(stored, authSecret) {
  const d = createDecipheriv('aes-256-gcm', legacyKey(authSecret), stored.subarray(0, 12));
  d.setAuthTag(stored.subarray(12, 28));
  return base32Decode(Buffer.concat([d.update(stored.subarray(28)), d.final()]).toString('utf8'));
}
export function totp(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[19] & 15;
  return (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000;
}

async function hasColumn(sql, name) {
  const [r] = await sql`SELECT count(*)::int AS n FROM information_schema.columns
                        WHERE table_schema = 'public' AND table_name = 'mfa_factors' AND column_name = ${name}`;
  return r.n === 1;
}
/** Which format a stored value is in: 'sealed' if the database key opens it, else 'legacy'. */
async function formatOf(sql, value) {
  try {
    await sql.begin(async (tx) => {
      await tx`SELECT aa_security.unseal(${value})`;
      throw Object.assign(new Error('probe'), { probe: true });
    });
  } catch (e) {
    if (e.probe) return 'sealed';
  }
  return 'legacy';
}

export async function run(step, sql, authSecret, log = console.log) {
  const at = () => new Date().toISOString();
  if (step === 'inventory') {
    const rows =
      await sql`SELECT account_id, confirmed_at IS NOT NULL AS confirmed, secret_enc FROM mfa_factors ORDER BY account_id`;
    const out = [];
    for (const r of rows)
      out.push({ account: r.account_id, confirmed: r.confirmed, format: await formatOf(sql, r.secret_enc) });
    log(
      JSON.stringify({
        step,
        at: at(),
        factors: out.length,
        legacy: out.filter((r) => r.format === 'legacy').length,
        rows: out,
      }),
    );
    return out;
  }
  if (step === 'stage') {
    await sql`ALTER TABLE mfa_factors ADD COLUMN IF NOT EXISTS secret_sealed bytea`;
    const rows =
      await sql`SELECT account_id, secret_enc FROM mfa_factors WHERE secret_sealed IS NULL ORDER BY account_id`;
    const result = [];
    for (const r of rows) {
      if ((await formatOf(sql, r.secret_enc)) === 'sealed') {
        result.push({ account: r.account_id, ok: true, note: 'already sealed' });
        continue;
      }
      let ok = false;
      try {
        const plain = legacyDecrypt(r.secret_enc, authSecret);
        ok = await sql.begin(async (tx) => {
          const [s] = await tx`UPDATE mfa_factors SET secret_sealed = aa_security.seal(${plain})
                                WHERE account_id = ${r.account_id} AND secret_enc = ${r.secret_enc} RETURNING secret_sealed`;
          if (!s) return false;
          const [u] = await tx`SELECT aa_security.unseal(${s.secret_sealed}) = ${plain} AS same`;
          if (!u.same) throw new Error('unseal mismatch');
          return true;
        });
        plain.fill(0);
      } catch {
        ok = false;
      }
      result.push({ account: r.account_id, ok });
    }
    log(
      JSON.stringify({
        step,
        at: at(),
        staged: result.filter((r) => r.ok).length,
        failed: result.filter((r) => !r.ok).length,
        rows: result,
      }),
    );
    return result;
  }
  if (step === 'verify') {
    const rows = await sql`SELECT account_id, secret_enc, secret_sealed FROM mfa_factors ORDER BY account_id`;
    const result = [];
    const now = Math.floor(Date.now() / 30_000);
    for (const r of rows) {
      let ok = false;
      try {
        const plain = legacyDecrypt(r.secret_enc, authSecret);
        const [d] = await sql`SELECT aa_security.totp(aa_security.unseal(${r.secret_sealed}), ${now}) AS c`;
        ok = r.secret_sealed !== null && d.c === totp(plain, now);
        plain.fill(0);
      } catch {
        ok = false;
      }
      result.push({ account: r.account_id, ok });
    }
    log(
      JSON.stringify({
        step,
        at: at(),
        passed: result.filter((r) => r.ok).length,
        failed: result.filter((r) => !r.ok).length,
        rows: result,
      }),
    );
    return result;
  }
  if (step === 'switch') {
    await sql.begin(async (tx) => {
      const [n] = await tx`SELECT count(*) FILTER (WHERE secret_sealed IS NULL)::int AS missing FROM mfa_factors`;
      if (n.missing) throw new Error(`${n.missing} factors are not staged; run stage and verify first`);
      await tx`ALTER TABLE mfa_factors RENAME COLUMN secret_enc TO secret_enc_legacy`;
      await tx`ALTER TABLE mfa_factors RENAME COLUMN secret_sealed TO secret_enc`;
      await tx`ALTER TABLE mfa_factors ALTER COLUMN secret_enc SET NOT NULL, ALTER COLUMN secret_enc_legacy DROP NOT NULL`;
      await tx`REVOKE ALL (secret_enc_legacy) ON mfa_factors FROM PUBLIC`;
    });
    log(JSON.stringify({ step, at: at(), switched: true }));
    return true;
  }
  if (step === 'rollback') {
    if (!(await hasColumn(sql, 'secret_enc_legacy')))
      throw new Error('no legacy column: rollback is no longer possible');
    await sql.begin(async (tx) => {
      await tx`ALTER TABLE mfa_factors RENAME COLUMN secret_enc TO secret_sealed`;
      await tx`ALTER TABLE mfa_factors RENAME COLUMN secret_enc_legacy TO secret_enc`;
      await tx`ALTER TABLE mfa_factors ALTER COLUMN secret_enc SET NOT NULL, ALTER COLUMN secret_sealed DROP NOT NULL`;
    });
    log(JSON.stringify({ step, at: at(), rolled_back: true }));
    return true;
  }
  throw new Error(`unknown step ${step}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const step = process.argv[2];
  if (!step || process.env.RESEAL_CONFIRM !== step) {
    console.error(
      'Usage: RESEAL_CONFIRM=<step> node scripts/reseal-totp.PROPOSED.mjs <inventory|stage|verify|switch|rollback>',
    );
    process.exit(2);
  }
  if (!process.env.RESEAL_DATABASE_URL) {
    console.error('RESEAL_DATABASE_URL is not set');
    process.exit(2);
  }
  const sql = postgres(process.env.RESEAL_DATABASE_URL, { max: 1, onnotice: () => {} });
  run(step, sql, process.env.AUTH_SECRET)
    .then(() => sql.end())
    .catch(async (e) => {
      console.error(JSON.stringify({ step, error: e instanceof Error ? e.message.slice(0, 200) : 'failed' }));
      await sql.end();
      process.exit(1);
    });
}
