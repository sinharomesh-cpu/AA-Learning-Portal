/**
 * Bounded retry of a WHOLE database operation after a deadlock (40P01) or a serialization failure
 * (40001). RD-1 dual author, BA review of proposal v5 (10 Nov 2026), §2.
 *
 * Rules (why it is safe):
 * - `run` must be the complete operation: its own authorisation checks and its own transaction
 *   (`sql.begin`). PostgreSQL has already rolled that transaction back when one of these errors
 *   reaches us, so nothing of the failed attempt remains, and the next attempt starts from the
 *   beginning, checking authorisation again against current data. No single statement is ever
 *   re-run inside an aborted transaction.
 * - Only operations whose effect is the same whether they run once or are re-run after a full
 *   rollback may be wrapped (replace-the-draft, start-if-none, publish-the-draft, discard-the-draft).
 * - Every other error is re-thrown at once, unchanged. Running out of attempts is reported to the
 *   caller as a conflict (never swallowed) and logged without personal data.
 */
export const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001']);

export function conflictCode(e: unknown): string | null {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_SQLSTATES.has(code) ? code : null;
}

export type RetryOutcome<T> = { ok: true; value: T; attempts: number } | { ok: false; code: string; attempts: number };

export interface RetryOptions {
  /** Total attempts, including the first (default 3). */
  attempts?: number;
  /** Delay before retry n is roughly n × baseDelayMs, with jitter (default 25 ms). */
  baseDelayMs?: number;
  /** Called before each retry, for tests and diagnostics. */
  onRetry?: (info: { code: string; attempt: number }) => void;
  /** A label for the log line when every attempt failed (no personal data). */
  label?: string;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withConflictRetry<T>(
  run: () => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryOutcome<T>> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const base = options.baseDelayMs ?? 25;
  let last = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return { ok: true, value: await run(), attempts: attempt };
    } catch (e) {
      const code = conflictCode(e);
      if (!code) throw e;
      last = code;
      if (attempt < attempts) {
        options.onRetry?.({ code, attempt });
        await pause(base * attempt + Math.floor(Math.random() * base));
      }
    }
  }
  console.error(
    `${options.label ?? 'database operation'}: still conflicting after ${attempts} attempts (${last}); nothing was saved.`,
  );
  return { ok: false, code: last, attempts };
}
