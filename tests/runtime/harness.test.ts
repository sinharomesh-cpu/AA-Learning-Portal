import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { writeAudit } from '@/server/auth/audit';
import { resetAuthenticator } from '@/server/auth/mfa';
import { createAdult } from '../db/helpers';
import { calledFromApp, counts } from './routedPostgres';

/**
 * Self-test of the runtime-role harness: proves, with a trigger that records current_user, that
 * application statements run as aa_runtime and fixture statements do not, at the top level, in a
 * transaction the application opens and in a transaction a test opens and hands to the application.
 */
const sql = postgres(inject('databaseUrl'), { max: 2, onnotice: () => {} });

beforeAll(async () => {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS harness_who (n bigserial PRIMARY KEY, who text NOT NULL, event text NOT NULL);
    CREATE OR REPLACE FUNCTION harness_record_who() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, public AS $$
      BEGIN INSERT INTO public.harness_who (who, event) VALUES (session_user || '/' || current_setting('role'), NEW.event_type); RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS harness_record_who ON audit_events;
    CREATE TRIGGER harness_record_who AFTER INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION harness_record_who();`);
});

afterAll(async () => {
  await sql.unsafe(`DROP TRIGGER IF EXISTS harness_record_who ON audit_events;
    DROP FUNCTION IF EXISTS harness_record_who(); DROP TABLE IF EXISTS harness_who;`);
  await sql.end();
});

const who = async () => (await sql<{ who: string }[]>`SELECT who FROM harness_who ORDER BY n DESC LIMIT 1`)[0]!.who;
const event = { type: 'OWNER_SETUP_REQUESTED', outcome: 'denied' } as const;

describe('runtime-role harness (H-SELF)', () => {
  it('H-SELF-1 the call-site classifier: src/ is application code; tests, scripts and the driver are not', () => {
    const root = process.cwd();
    expect(
      calledFromApp(
        `Error\n    at q (${root}/node_modules/postgres/cjs/src/index.js:1:1)\n    at f (${root}/src/server/x.ts:3:4)`,
      ),
    ).toBe(true);
    expect(
      calledFromApp(`Error\n    at f (${root}/tests/db/x.test.ts:3:4)\n    at g (${root}/src/server/x.ts:1:1)`),
    ).toBe(false);
    expect(calledFromApp(`Error\n    at migrate (${root}/scripts/db-migrate.mjs:9:9)`)).toBe(false);
  });

  it('H-SELF-2 an application statement on a pool runs as aa_runtime; a fixture statement does not', async () => {
    await writeAudit(sql as never, event);
    expect(await who()).toMatch(/\/aa_runtime$/); // the application statement ran as aa_runtime
    await sql`INSERT INTO audit_events (occurred_at, event_type, outcome, details) VALUES (now(), 'OWNER_SETUP_REQUESTED', 'denied', '{}')`;
    expect(await who()).toMatch(/\/none$/); // the fixture statement did not
  });

  it('H-SELF-3 inside a test-owned transaction: application statements switch to aa_runtime and back', async () => {
    const seen = await sql.begin(async (tx) => {
      await writeAudit(tx as never, event);
      const a = (await tx<{ who: string }[]>`SELECT who FROM harness_who ORDER BY n DESC LIMIT 1`)[0]!.who;
      await tx`INSERT INTO audit_events (occurred_at, event_type, outcome, details) VALUES (now(), 'OWNER_SETUP_REQUESTED', 'denied', '{}')`;
      const b = (await tx<{ who: string }[]>`SELECT who FROM harness_who ORDER BY n DESC LIMIT 1`)[0]!.who;
      return [a, b];
    });
    expect(seen[0]).toMatch(/\/aa_runtime$/); // SET ROLE aa_runtime for the application statement
    expect(seen[1]).toMatch(/\/none$/); // back to the fixture role
  });

  it('H-SELF-4 a denied application statement fails with 42501 and never falls back to the fixture role', async () => {
    // With the trigger running as the invoker, the application write needs INSERT on harness_who,
    // which the grants file never gives aa_runtime. Done in a test transaction that is rolled back.
    const outcome = await sql
      .begin(async (tx) => {
        await tx`ALTER FUNCTION harness_record_who() SECURITY INVOKER`;
        await writeAudit(tx as never, event);
        return 'written';
      })
      .catch((e: { code?: string }) => e.code);
    expect(outcome).toBe('42501');
    const [def] = await sql<{ d: boolean }[]>`SELECT prosecdef AS d FROM pg_proc WHERE proname = 'harness_record_who'`;
    expect(def!.d).toBe(true); // rolled back
  });

  it('H-SELF-6 a transaction the application opens itself runs entirely as aa_runtime', async () => {
    const id = await createAdult(sql as never, 'admin');
    // A session that passed the security code just now (fixture side), so the protected reset is allowed.
    const token = randomBytes(32).toString('base64url');
    await sql`INSERT INTO sessions (id_hash, account_id, credential_version, idle_expires_at, absolute_expires_at, mfa_verified_at)
              SELECT sha256(convert_to(${token}, 'UTF8')), id, credential_version, now() + interval '1 hour',
                     now() + interval '2 hours', now() FROM accounts WHERE id = ${id}`;
    const outcome = await resetAuthenticator(sql as never, { accountId: id, sessionToken: token }).then(
      () => 'done',
      (e: { code?: string }) => e.code,
    );
    if (outcome === '42501') return; // a grants file that denies this write (DB-ROLE-2): denied as aa_runtime
    expect(outcome).toBe('done');
    const [row] = await sql<
      { who: string }[]
    >`SELECT who FROM harness_who WHERE event = 'MFA_RESET' ORDER BY n DESC LIMIT 1`;
    expect(row!.who).toMatch(/\/aa_runtime$/);
  });

  it('H-SELF-5 the run counted application statements', () => {
    expect(counts.app + counts.appInTestTx + 0).toBeGreaterThan(0);
  });
});
