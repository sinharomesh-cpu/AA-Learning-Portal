#!/usr/bin/env node
// PROPOSED, PREPARATION ONLY (PO-21, approved 29 Dec 2026): fresh recovery codes at the controlled DB-ROLE-2
// cut-over. Running it on TEST or production is a separate approval; nothing here runs automatically.
//
// Why: existing recovery codes were hashed with an application key. After the cut-over, codes are checked only
// in the database (aa_security.mfa_redeem_recovery) with an owner-only key, so the old codes can no longer work.
// This procedure makes that explicit and auditable: it invalidates them, records it, and leaves each Admin and
// the Super Admin to create fresh codes after their next sign-in (the Security page then shows 0 left and asks).
//
// Steps, each a separate invocation (RESEAL_CONFIRM-style guard: CUTOVER_CONFIRM must equal the step name):
//   inventory   per privileged account: confirmed factor, unused codes, codes created before the cut-over mark
//   invalidate  one transaction: every unused code created before CUTOVER_AT gets used_at = CUTOVER_AT, and one
//               RECOVERY_CODES_INVALIDATED audit row per account {count, reason:'cutover'}
//   verify      no unused pre-cut-over code remains; lists the accounts that still need fresh codes
//   rollback    only while no account has created new codes since: used_at back to NULL for exactly the rows
//               this cut-over invalidated (used_at = CUTOVER_AT), with a RECOVERY_CODES_RESTORED row each.
//               Useful only if the application itself is rolled back to before DB-ROLE-2
// Inputs (environment only): CUTOVER_DATABASE_URL (owner credential), CUTOVER_AT (ISO time, the same value for
// every step), CUTOVER_CONFIRM. Output: account ids and counts only; never a code or a hash.
import postgres from 'postgres';

export async function run(step, sql, cutoverAt, log = console.log) {
  const at = new Date(cutoverAt);
  if (Number.isNaN(at.getTime())) throw new Error('CUTOVER_AT must be an ISO date-time');
  const priv = sql`SELECT id FROM accounts WHERE role IN ('admin', 'superadmin')`;
  if (step === 'inventory') {
    const rows = await sql`
      SELECT a.id AS account, a.role, (f.confirmed_at IS NOT NULL) AS factor,
             count(r.id) FILTER (WHERE r.used_at IS NULL)::int AS unused,
             count(r.id) FILTER (WHERE r.used_at IS NULL AND r.created_at < ${at})::int AS unused_before_cutover
      FROM accounts a LEFT JOIN mfa_factors f ON f.account_id = a.id LEFT JOIN recovery_codes r ON r.account_id = a.id
      WHERE a.role IN ('admin', 'superadmin') GROUP BY a.id, a.role, f.confirmed_at ORDER BY a.role DESC, a.id`;
    log(JSON.stringify({ step, cutover_at: at.toISOString(), accounts: rows.length, rows }));
    return rows;
  }
  if (step === 'invalidate') {
    const rows = await sql.begin(async (tx) => {
      const done = await tx`
        UPDATE recovery_codes SET used_at = ${at}
         WHERE used_at IS NULL AND created_at < ${at} AND account_id IN (${priv})
        RETURNING account_id`;
      const per = {};
      for (const r of done) per[r.account_id] = (per[r.account_id] ?? 0) + 1;
      for (const [account, count] of Object.entries(per)) {
        await tx`INSERT INTO audit_events (occurred_at, event_type, outcome, actor_id, subject_id, details)
                 VALUES (${at}, 'RECOVERY_CODES_INVALIDATED', 'success', NULL, ${account},
                         ${sql.json({ count, reason: 'cutover' })})`;
      }
      return Object.entries(per).map(([account, count]) => ({ account, count }));
    });
    log(
      JSON.stringify({
        step,
        cutover_at: at.toISOString(),
        accounts: rows.length,
        codes: rows.reduce((n, r) => n + r.count, 0),
        rows,
      }),
    );
    return rows;
  }
  if (step === 'verify') {
    const [left] = await sql`SELECT count(*)::int AS n FROM recovery_codes
                             WHERE used_at IS NULL AND created_at < ${at} AND account_id IN (${priv})`;
    const need = await sql`
      SELECT a.id AS account FROM accounts a
      WHERE a.role IN ('admin', 'superadmin')
        AND NOT EXISTS (SELECT 1 FROM recovery_codes r WHERE r.account_id = a.id AND r.used_at IS NULL)
      ORDER BY a.id`;
    const ok = left.n === 0;
    log(
      JSON.stringify({
        step,
        cutover_at: at.toISOString(),
        ok,
        unused_old_codes: left.n,
        need_fresh_codes: need.map((r) => r.account),
      }),
    );
    return { ok, needFresh: need.map((r) => r.account) };
  }
  if (step === 'rollback') {
    const rows = await sql.begin(async (tx) => {
      const [fresh] =
        await tx`SELECT count(*)::int AS n FROM recovery_codes WHERE created_at >= ${at} AND account_id IN (${priv})`;
      if (fresh.n) throw new Error(`refused: ${fresh.n} new codes were created after the cut-over`);
      const back = await tx`UPDATE recovery_codes SET used_at = NULL
                            WHERE used_at = ${at} AND created_at < ${at} AND account_id IN (${priv}) RETURNING account_id`;
      const per = {};
      for (const r of back) per[r.account_id] = (per[r.account_id] ?? 0) + 1;
      for (const [account, count] of Object.entries(per)) {
        await tx`INSERT INTO audit_events (event_type, outcome, actor_id, subject_id, details)
                 VALUES ('RECOVERY_CODES_RESTORED', 'success', NULL, ${account}, ${sql.json({ count, reason: 'cutover_rollback' })})`;
      }
      return Object.entries(per).map(([account, count]) => ({ account, count }));
    });
    log(JSON.stringify({ step, cutover_at: at.toISOString(), accounts: rows.length, rows }));
    return rows;
  }
  throw new Error(`unknown step ${step}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const step = process.argv[2];
  if (!step || process.env.CUTOVER_CONFIRM !== step || !process.env.CUTOVER_AT || !process.env.CUTOVER_DATABASE_URL) {
    console.error(
      'Usage: CUTOVER_DATABASE_URL=… CUTOVER_AT=<ISO> CUTOVER_CONFIRM=<step> node scripts/recovery-cutover.PROPOSED.mjs <inventory|invalidate|verify|rollback>',
    );
    process.exit(2);
  }
  const sql = postgres(process.env.CUTOVER_DATABASE_URL, { max: 1, onnotice: () => {} });
  run(step, sql, process.env.CUTOVER_AT)
    .then(() => sql.end())
    .catch(async (e) => {
      console.error(JSON.stringify({ step, error: e instanceof Error ? e.message.slice(0, 200) : 'failed' }));
      await sql.end();
      process.exit(1);
    });
}
