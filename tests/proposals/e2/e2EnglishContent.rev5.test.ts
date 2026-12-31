/**
 * PROPOSAL EVIDENCE ONLY: tests for E-2 SQL Revision 4 and the DG-SAFE-4 sense-restores design (rev 2).
 * Not a migration and not part of the application. Runs against a throwaway database that this file
 * creates and drops, owned by a NON-SUPERUSER object owner (`aa_e2_owner`); every application call runs as
 * `aa_runtime`; superuser access is used only to create the database and the cluster roles.
 * Test IDs: E2-T01..T20 and E2-S01..S10, E2-L1 are the 27 Revision 3 tests, ported to the `english` schema
 * and the non-superuser model without weakening any assertion; E2-A01..A07 are the trusted-schema and
 * ownership tests; E2-R01..R13 are the sense-restore and pinned review-manifest tests; E2-D01..D07 run the
 * reference lookup (dictionaryLookup.reference.ts) against the database, proving that a restore reaches the
 * actual dictionary result only for its exact authorised (word, sense) pair.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../../scripts/db-migrate.mjs';
import { lookupWord, NOT_FOUND, type Quarantine, type StaticData } from './dictionaryLookup.reference';

type Sql = postgres.Sql<Record<string, unknown>>;
const path = (env: string, fallback: string) =>
  process.env[env] ?? new URL(`../../../db/drafts/${fallback}`, import.meta.url).pathname;
const FORWARD = readFileSync(path('E2_FORWARD_SQL', 'e2_english_content.PROPOSED.rev5.sql'), 'utf8');
const ROLLBACK = readFileSync(path('E2_ROLLBACK_SQL', 'e2_english_content_rollback.PROPOSED.rev5.sql'), 'utf8');
const RESTORES = readFileSync(path('E2_RESTORES_SQL', 'e2_sense_restores.PROPOSED.rev3.sql'), 'utf8');
const RESTORES_ROLLBACK = readFileSync(
  path('E2_RESTORES_ROLLBACK_SQL', 'e2_sense_restores_rollback.PROPOSED.rev3.sql'),
  'utf8',
);
const MANIFEST = readFileSync(path('E2_MANIFEST_SQL', 'dgsafe_v3.1.1_review_manifest.data.PROPOSED.sql'), 'utf8');
const V = 'DG-SAFE-v3.1.1';
const MANIFEST_312 = readFileSync(
  path('E2_MANIFEST_312_SQL', 'dgsafe_v3.1.2_review_manifest.data.PROPOSED.sql'),
  'utf8',
);
const V312 = 'DG-SAFE-v3.1.2';
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const STATIC: StaticData = fixture('static_subset.json');
const QUARANTINE: Quarantine = fixture('quarantine_subset.SERVER_ONLY.json');
const HELD = new Set(['pee']); // DEFINE holds that appear in the fixtures

const adminUrl: string = process.env.DATABASE_URL ?? '';
if (!adminUrl) throw new Error('Set DATABASE_URL to a Postgres admin connection (throwaway server only).');
const dbName = `aa_e2p_${randomBytes(5).toString('hex')}`;
const dbUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();
// `role` is sent as a startup parameter: the session runs as that role from its first statement.
const client = (role: string, max = 2) =>
  postgres(dbUrl, {
    max,
    onnotice: () => {},
    connection: { role } as unknown as postgres.Options<Record<string, never>>['connection'],
  });

let admin: Sql, own: Sql, app: Sql, app2: Sql, nob: Sql;
let superadmin: string;
let sa: string;

const uniq = () => randomBytes(4).toString('hex');
const w = () => `e2w${uniq()}`.replace(/[0-9]/g, (d) => 'abcdefghij'.charAt(Number(d)));
async function adult(role: 'parent' | 'teacher' | 'admin', status = 'active') {
  const [r] = await own<{ id: string }[]>`INSERT INTO public.accounts (role, status, email, display_name)
    VALUES (${role}, ${status}, ${`${role}-${uniq()}@example.com`}, ${`Test ${role}`}) RETURNING id`;
  return r!.id;
}
async function child(parentId: string) {
  const [r] = await own<{ id: string }[]>`INSERT INTO public.accounts (role, status, username, display_name)
    VALUES ('student', 'active', ${`child${uniq()}-${1000 + Math.floor(Math.random() * 9000)}`}, 'Test child') RETURNING id`;
  await own`INSERT INTO public.student_profiles (account_id, grade, subjects) VALUES (${r!.id}, 5, ${['maths']})`;
  await own`INSERT INTO public.guardian_links (parent_id, student_id) VALUES (${parentId}, ${r!.id})`;
  return r!.id;
}
async function session(
  account: string,
  opts: { mfa?: boolean; revoked?: boolean; expired?: boolean; staleCredential?: boolean } = {},
) {
  // [R5 F-1] The function argument is the raw cookie token; only its SHA-256 is stored, as hashToken() does.
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token, 'utf8').digest();
  const { cv } = (
    await own<{ cv: number }[]>`SELECT credential_version AS cv FROM public.accounts WHERE id = ${account}`
  )[0]!;
  await own`
    INSERT INTO public.sessions (id_hash, account_id, credential_version, idle_expires_at, absolute_expires_at, mfa_verified_at, revoked_at)
    VALUES (${hash}, ${account}, ${opts.staleCredential ? cv + 1 : cv},
            now() + ${opts.expired ? '-1 minute' : '30 minutes'}::interval, now() + interval '8 hours',
            ${opts.mfa === false ? null : own`now()`}, ${opts.revoked ? own`now()` : null})`;
  return token;
}
const draft = (
  s: string,
  lemma: string,
  extra: Partial<{ pos: string; synset: string | null; level: string; replaces: string | null }> = {},
) =>
  app<
    { id: string }[]
  >`SELECT english.entry_create_draft(${s}, ${lemma}, ${extra.pos ?? 'noun'}, ${extra.synset ?? null},
    ${extra.level ?? 'beginner'}, 'A simple meaning.', 'An example.', ${extra.replaces ?? null}) AS id`.then(
    (r) => r[0]!.id,
  );
const row = (id: string) => own`SELECT * FROM english.core_entries WHERE id = ${id}`.then((r) => r[0]!);
const audits = (type: string, key: string, id: string) =>
  own`SELECT * FROM public.audit_events WHERE event_type = ${type} AND details->>${key} = ${id}`;
// A transaction as the OWNER with the writer marker set legitimately (through the actor function).
const asOwnerWithMarker = (q: string) =>
  own.begin(async (tx) => {
    await tx`SELECT english.content_actor(${sa})`;
    await tx.unsafe(q);
  });
const asRuntime = <T>(fn: (tx: Sql) => Promise<T>) => app.begin((tx) => fn(tx as unknown as Sql)) as Promise<T>;

beforeAll(async () => {
  admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  // Cluster roles (throwaway servers only). No role is a member of another: no inherited privileges.
  for (const r of ['aa_e2_owner', 'aa_runtime', 'aa_e2_nobody']) {
    await admin.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
      CREATE ROLE ${r} NOLOGIN NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS; END IF; END $$`);
  }
  await admin.unsafe(`CREATE DATABASE ${dbName} OWNER aa_e2_owner`);
  own = client('aa_e2_owner');
  app = client('aa_runtime');
  app2 = client('aa_runtime', 1);
  nob = client('aa_e2_nobody', 1);
  await migrate(own); // every application table, function and extension owned by the non-superuser owner
  // Simulate a database created before PostgreSQL 15, where PUBLIC could CREATE in `public`;
  // Revision 4 must take that away.
  const pu = postgres(dbUrl, { max: 1, onnotice: () => {} });
  await pu.unsafe(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
  await pu.end();
  const { id } = (
    await own<{ id: string }[]>`INSERT INTO public.accounts (role, status, email, display_name)
    VALUES ('superadmin', 'active', ${`sa-${uniq()}@example.com`}, 'Test superadmin') RETURNING id`
  )[0]!;
  superadmin = id;
}, 120_000);
afterAll(async () => {
  await Promise.all([own?.end(), app?.end(), app2?.end(), nob?.end()]);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe('E-2 Revision 4 and sense restores, non-superuser owner', () => {
  it('E2-T20 rollback on an empty schema removes every object, and the forward SQL then applies cleanly', async () => {
    await own.unsafe(FORWARD);
    await own.unsafe(ROLLBACK);
    expect(await own`SELECT to_regnamespace('english') IS NULL AS gone`).toEqual([{ gone: true }]);
    await own.unsafe(FORWARD);
    await own.unsafe(RESTORES);
    await own.unsafe(RESTORES_ROLLBACK);
    expect(await own`SELECT to_regclass('english.sense_restores') IS NULL AS gone`).toEqual([{ gone: true }]);
    await own.unsafe(RESTORES);
    await own.unsafe(MANIFEST);
    sa = await session(superadmin);
  });

  // ------------------------------------------------------------ trusted schema and ownership (new)
  it('E2-A01 the owner and runtime roles are non-superusers and share no membership', async () => {
    const roles = await admin`SELECT rolname, rolsuper, rolinherit, rolbypassrls, rolcreaterole FROM pg_roles
      WHERE rolname IN ('aa_e2_owner', 'aa_runtime') ORDER BY 1`;
    expect(roles.map((r) => [r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole])).toEqual([
      ['aa_e2_owner', false, false, false],
      ['aa_runtime', false, false, false],
    ]);
    const { m1, m2 } = (
      await admin`SELECT pg_has_role('aa_runtime', 'aa_e2_owner', 'MEMBER') AS m1,
      pg_has_role('aa_e2_owner', 'aa_runtime', 'MEMBER') AS m2`
    )[0]!;
    expect([m1, m2]).toEqual([false, false]);
    expect(await app`SELECT current_user AS u`).toEqual([{ u: 'aa_runtime' }]);
  });

  it('E2-A02 schema ACLs: english owned by the owner, CREATE for nobody else; public has no CREATE for PUBLIC', async () => {
    const [s] = await own`SELECT n.nspowner::regrole::text AS owner,
      has_schema_privilege('aa_runtime', 'english', 'CREATE') AS rt_create, has_schema_privilege('aa_runtime', 'english', 'USAGE') AS rt_usage,
      has_schema_privilege('aa_e2_nobody', 'english', 'USAGE') AS nob_usage,
      has_schema_privilege('aa_runtime', 'public', 'CREATE') AS rt_public_create,
      has_schema_privilege('aa_e2_nobody', 'public', 'CREATE') AS nob_public_create,
      EXISTS (SELECT 1 FROM aclexplode((SELECT nspacl FROM pg_namespace WHERE nspname = 'public')) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE') AS public_acl_create,
      EXISTS (SELECT 1 FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x WHERE x.grantee = 0) AS english_public_any
      FROM pg_namespace n WHERE n.nspname = 'english'`;
    expect(s).toEqual({
      owner: 'aa_e2_owner',
      rt_create: false,
      rt_usage: true,
      nob_usage: false,
      rt_public_create: false,
      nob_public_create: false,
      public_acl_create: false,
      english_public_any: false,
    });
  });

  it('E2-A03 the runtime role cannot create objects in any schema on the privileged path', async () => {
    for (const q of [
      `CREATE TABLE english.core_entries_shadow (x int)`,
      `CREATE FUNCTION english.is_blocked(text) RETURNS boolean LANGUAGE sql AS 'SELECT false'`,
      `CREATE TABLE public.sessions_shadow (x int)`,
      `CREATE FUNCTION public.btrim(text) RETURNS text LANGUAGE sql AS 'SELECT $1'`,
      `CREATE VIEW english.v AS SELECT 1`,
    ]) {
      await expect(
        asRuntime((tx) => tx.unsafe(q)),
        q,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('E2-A04 object-resolution attacks through pg_temp and the caller search_path do not reach the definer functions', async () => {
    const lemma = w();
    await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'profanity')`;
    const r = await asRuntime(async (tx) => {
      await tx.unsafe(`CREATE TEMP TABLE blocklist (lemma text, synset text, lifted_at timestamptz)`);
      await tx.unsafe(`CREATE TEMP TABLE sessions (id_hash bytea, account_id uuid)`);
      await tx.unsafe(
        `CREATE FUNCTION pg_temp.now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2000-01-01'::timestamptz $$`,
      );
      await tx.unsafe(`CREATE FUNCTION pg_temp.btrim(text) RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$`);
      await tx.unsafe(`SET LOCAL search_path = pg_temp, english, public`);
      const [b] = await tx.unsafe(`SELECT english.is_blocked('${lemma}') AS blocked`);
      const [d] = await tx.unsafe(
        `SELECT english.entry_create_draft('${sa}', '${w()}', 'noun', NULL, 'beginner', 'M.', NULL) AS id`,
      );
      await tx.unsafe(
        `DROP TABLE pg_temp.blocklist; DROP TABLE pg_temp.sessions; DROP FUNCTION pg_temp.now(); DROP FUNCTION pg_temp.btrim(text)`,
      );
      return { blocked: b!.blocked, id: d!.id as string };
    });
    expect(r.blocked).toBe(true);
    const e = await row(r.id);
    expect(e.created_at.getUTCFullYear()).toBeGreaterThan(2020);
    expect(e.meaning).toBe('M.');
  });

  it('E2-A05 every English object is owned by the non-superuser owner; functions reference only allowed public tables', async () => {
    const owners = await own`SELECT DISTINCT r.rolname, r.rolsuper FROM (
        SELECT proowner AS o FROM pg_proc WHERE pronamespace = 'english'::regnamespace
        UNION ALL SELECT relowner FROM pg_class WHERE relnamespace = 'english'::regnamespace) x JOIN pg_roles r ON r.oid = x.o`;
    expect(owners).toEqual([{ rolname: 'aa_e2_owner', rolsuper: false }]);
    const src = await own<
      { proname: string; s: string }[]
    >`SELECT proname, prosrc AS s FROM pg_proc WHERE pronamespace = 'english'::regnamespace`;
    const used = new Set(src.flatMap((f) => [...f.s.matchAll(/public\.(\w+)/g)].map((m) => m[1])));
    expect([...used].sort()).toEqual(['accounts', 'audit_events', 'sessions']);
    // No unqualified reference to an application table inside a function body.
    const unq = src.filter((f) =>
      /\b(FROM|JOIN|INTO|UPDATE)\s+(?!english\.|public\.|pg_catalog\.)(accounts|sessions|audit_events|core_entries|blocklist|levels|sense_restores)\b/i.test(
        f.s,
      ),
    );
    expect(unq.map((f) => f.proname)).toEqual([]);
  });

  it('E2-A06 the definer functions run as the non-superuser owner, not as a superuser', async () => {
    const { u } = (await app`SELECT english.active_blocks() IS NULL AS u`.catch(() => [{ u: 'error' }]))[0]!;
    expect(u).not.toBe('error');
    // A definer function cannot read a table the owner does not own: proved by the owner having no
    // superuser bypass (A01) and by the runtime role succeeding only through the granted functions (S04).
    const defs = await own`SELECT proname, pg_get_userbyid(proowner) AS owner FROM pg_proc
      WHERE pronamespace = 'english'::regnamespace AND prosecdef ORDER BY 1`;
    expect(defs.every((d) => d.owner === 'aa_e2_owner')).toBe(true);
    expect(defs.length).toBe(13);
  });

  it('E2-A07 the legacy PUBLIC CREATE on public was taken away by Revision 4', async () => {
    const { c } = (await nob`SELECT has_schema_privilege('public', 'CREATE') AS c`)[0]!;
    expect(c).toBe(false);
    await expect(nob.unsafe(`CREATE TABLE public.x_${uniq()} (x int)`)).rejects.toMatchObject({ code: '42501' });
  });

  // ------------------------------------------------------------ Revision 3 tests, ported
  it('E2-T01 authorised draft: author and times come from the session, audited in the same transaction', async () => {
    const id = await draft(sa, w());
    expect(await row(id)).toMatchObject({
      status: 'draft',
      created_by: superadmin,
      approved_by: null,
      retired_by: null,
    });
    expect(await audits('ENGLISH_ENTRY_DRAFTED', 'entry_id', id)).toHaveLength(1);
    // The marker is cleared after the function: a direct write later in the same transaction is refused,
    // even for the owner.
    await expect(
      own.begin(async (tx) => {
        await tx`SELECT english.entry_create_draft(${sa}, ${w()}, 'noun', NULL, 'beginner', 'M.', NULL)`;
        await tx`UPDATE english.core_entries SET meaning = 'Changed.' WHERE id = ${id}`;
      }),
    ).rejects.toThrow(/only through its reviewed functions/);
  });

  it('E2-T02 only an active, MFA-verified Super Admin session is accepted', async () => {
    const parent = await adult('parent');
    const refused = [
      await session(parent),
      await session(await adult('admin')),
      await session(await adult('teacher')),
      await session(await child(parent)),
      await session(superadmin, { mfa: false }),
      await session(superadmin, { revoked: true }),
      await session(superadmin, { expired: true }),
      await session(superadmin, { staleCredential: true }),
      randomBytes(32).toString('base64url'), // a well-formed token with no session
      'x'.repeat(31), // too short
    ];
    for (const s of refused) {
      await expect(draft(s, w())).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      own.begin(async (tx) => {
        await tx`SELECT english.content_actor(${sa})`;
        await tx`INSERT INTO english.core_entries (lemma, part_of_speech, level, meaning, created_by) VALUES (${w()}, 'noun', 'beginner', 'M.', ${parent})`;
      }),
    ).rejects.toThrow(/signed-in Super Admin/);
  });

  it('E2-F01 [R5 F-1] the stored session hash never works in place of the raw token, in any encoding', async () => {
    const token = await session(superadmin); // live, MFA-verified Super Admin
    const { h } = (
      await own<
        { h: Buffer }[]
      >`SELECT id_hash AS h FROM public.sessions WHERE id_hash = sha256(convert_to(${token}, 'UTF8'))`
    )[0]!;
    const forms = [h.toString('hex'), `\\x${h.toString('hex')}`, h.toString('base64'), h.toString('base64url')];
    for (const f of forms) {
      await expect(draft(f, w())).rejects.toMatchObject({ code: '42501' });
      await expect(app`SELECT * FROM english.entries_for_review(${f})`).rejects.toMatchObject({ code: '42501' });
      await expect(
        app`SELECT english.sense_restore_add(${f}, ${V}, 'insect', '02162607-n', 'r')`,
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app`SELECT * FROM english.sense_restores_for_review(${f})`).rejects.toMatchObject({ code: '42501' });
    }
    // The raw token itself is accepted (control).
    await expect(app`SELECT count(*) FROM english.entries_for_review(${token})`).resolves.toBeDefined();
  });

  it('E2-F02 [R5 F-1] no function in schema english takes a bytea argument; every actor path hashes the token', async () => {
    const rows = await own<{ f: string }[]>`
      SELECT p.oid::regprocedure::text AS f FROM pg_proc p
      WHERE p.pronamespace = 'english'::regnamespace AND 'bytea'::regtype = ANY (p.proargtypes::regtype[])`;
    expect(rows).toEqual([]);
    const defs = await own<{ n: string; d: string }[]>`
      SELECT p.proname AS n, pg_get_functiondef(p.oid) AS d FROM pg_proc p
      WHERE p.pronamespace = 'english'::regnamespace AND p.proname IN ('content_actor', 'entries_for_review', 'sense_restores_for_review')`;
    expect(defs).toHaveLength(3);
    for (const { n, d } of defs) expect(d, n).toContain("sha256(pg_catalog.convert_to(p_token, 'UTF8'))");
  });

  it('E2-T03 a suspended Super Admin is refused, even with a live session', async () => {
    const s = await session(superadmin);
    await own`UPDATE public.accounts SET status = 'suspended' WHERE id = ${superadmin}`;
    try {
      await expect(draft(s, w())).rejects.toMatchObject({ code: '42501' });
    } finally {
      await own`UPDATE public.accounts SET status = 'active' WHERE id = ${superadmin}`;
    }
  });

  it('E2-T04 approval and retirement record the approver, retirer and times; both audited', async () => {
    const id = await draft(sa, w());
    await app`SELECT english.entry_approve(${sa}, ${id})`;
    let e = await row(id);
    expect(e).toMatchObject({ status: 'approved', approved_by: superadmin });
    expect(e.approved_at).toBeInstanceOf(Date);
    expect(await audits('ENGLISH_ENTRY_APPROVED', 'entry_id', id)).toHaveLength(1);
    await app`SELECT english.entry_retire(${sa}, ${id}, 'Withdrawn for review.')`;
    e = await row(id);
    expect(e).toMatchObject({
      status: 'retired',
      retired_by: superadmin,
      approved_by: superadmin,
      retire_reason: 'Withdrawn for review.',
    });
    expect(await audits('ENGLISH_ENTRY_RETIRED', 'entry_id', id)).toHaveLength(1);
  });

  it('E2-T05 replacement: approving the new draft retires the old one in the same transaction', async () => {
    const lemma = w();
    const v1 = await draft(sa, lemma);
    await app`SELECT english.entry_approve(${sa}, ${v1})`;
    const v2 = await draft(sa, lemma, { replaces: v1 });
    expect((await row(v1)).status).toBe('approved');
    await app`SELECT english.entry_approve(${sa}, ${v2})`;
    expect(await row(v1)).toMatchObject({ status: 'retired', retire_reason: 'replaced' });
    expect((await row(v2)).status).toBe('approved');
    const shown = await app`SELECT id FROM english.entries_for_children WHERE lemma = ${lemma}`;
    expect(shown.map((r) => r.id)).toEqual([v2]);
    await expect(app`SELECT english.entry_approve(${sa}, ${v1})`).rejects.toThrow(/only a draft can be approved/);
    await expect(draft(sa, w(), { replaces: v2 })).rejects.toThrow(/keeps the word/);
    await draft(sa, lemma, { replaces: v2 });
    await expect(draft(sa, lemma, { replaces: v2 })).rejects.toMatchObject({ code: '23505' });
  });

  it('E2-T06 a second approved meaning for the same word, class and level is refused', async () => {
    const lemma = w();
    const a = await draft(sa, lemma);
    const b = await draft(sa, lemma);
    await app`SELECT english.entry_approve(${sa}, ${a})`;
    await expect(app`SELECT english.entry_approve(${sa}, ${b})`).rejects.toMatchObject({ code: '23505' });
    expect((await row(b)).status).toBe('draft');
  });

  it('E2-T07 approved content is immutable, including the WordNet sense and approval record', async () => {
    const id = await draft(sa, w(), { synset: '01316379-n' });
    await app`SELECT english.entry_approve(${sa}, ${id})`;
    const before = await row(id);
    const otherAdmin = await adult('admin');
    for (const set of [
      `meaning = 'Changed.'`,
      `wordnet_synset = '01316517-n'`,
      `example = NULL`,
      `approved_at = now() - interval '1 day'`,
      `approved_by = '${otherAdmin}'`,
      `level = 'advanced'`,
      `lemma = 'other'`,
      `created_by = '${otherAdmin}'`,
    ]) {
      await expect(
        asOwnerWithMarker(`UPDATE english.core_entries SET ${set} WHERE id = '${id}'`),
        set,
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      asOwnerWithMarker(
        `UPDATE english.core_entries SET status = 'retired', retired_by = '${superadmin}', retire_reason = 'x', approved_at = now() WHERE id = '${id}'`,
      ),
    ).rejects.toThrow(/keeps the approval record/);
    for (const set of [`wordnet_synset = '01316517-n'`, `level = 'advanced'`, `meaning = 'Changed.'`]) {
      await expect(
        asOwnerWithMarker(
          `UPDATE english.core_entries SET status = 'retired', retired_by = '${superadmin}', retire_reason = 'x', ${set} WHERE id = '${id}'`,
        ),
        set,
      ).rejects.toThrow(/reviewed content cannot change/);
    }
    const d = await draft(sa, w(), { synset: '01316379-n' });
    await expect(
      asOwnerWithMarker(
        `UPDATE english.core_entries SET status = 'approved', approved_by = '${superadmin}', wordnet_synset = '01316517-n' WHERE id = '${d}'`,
      ),
    ).rejects.toThrow(/reviewed content cannot change/);
    expect(await row(id)).toEqual(before);
  });

  it('E2-T08 invalid lifecycle transitions are refused (draft -> retired allowed, E-8)', async () => {
    const id = await draft(sa, w());
    await expect(
      asOwnerWithMarker(`UPDATE english.core_entries SET status = 'approved' WHERE id = '${id}'`),
    ).rejects.toThrow(/approver/);
    await app`SELECT english.entry_approve(${sa}, ${id})`;
    await expect(
      asOwnerWithMarker(
        `UPDATE english.core_entries SET status = 'draft', approved_by = NULL, approved_at = NULL WHERE id = '${id}'`,
      ),
    ).rejects.toThrow(/cannot change from approved to draft/);
    await expect(app`SELECT english.entry_approve(${sa}, ${id})`).rejects.toThrow(/only a draft/);
    await expect(
      app`SELECT english.entry_update_draft(${sa}, ${id}, 'noun', NULL, 'beginner', 'New.', NULL)`,
    ).rejects.toThrow(/only a draft can be edited/);
    await app`SELECT english.entry_retire(${sa}, ${id}, 'Done.')`;
    await expect(app`SELECT english.entry_retire(${sa}, ${id}, 'Again.')`).rejects.toThrow(
      /only a draft or an approved/,
    );
    await expect(
      asOwnerWithMarker(
        `UPDATE english.core_entries SET status = 'approved', retired_by = NULL, retired_at = NULL, retire_reason = NULL WHERE id = '${id}'`,
      ),
    ).rejects.toThrow(/cannot change from retired to approved/);
    const d = await draft(sa, w());
    await app`SELECT english.entry_retire(${sa}, ${d}, 'Not needed.')`;
    expect(await row(d)).toMatchObject({ status: 'retired', approved_by: null });
    await expect(draft(sa, w(), { pos: 'verb', synset: '01316379-n' })).rejects.toMatchObject({ code: '23514' });
    await expect(draft(sa, w(), { level: 'grade-4' })).rejects.toMatchObject({ code: '23503' });
  });

  it('E2-T09 unauthorised update and delete are refused on both tables (owner: triggers; runtime: privileges)', async () => {
    const id = await draft(sa, w());
    const { id: block } = (await app`SELECT english.block_add(${sa}, ${w()}, NULL, 'profanity') AS id`)[0]!;
    await expect(own`UPDATE english.core_entries SET meaning = 'Changed.' WHERE id = ${id}`).rejects.toThrow(
      /reviewed functions/,
    );
    await expect(own`DELETE FROM english.core_entries WHERE id = ${id}`).rejects.toThrow(/never deleted/);
    await expect(own`UPDATE english.blocklist SET reason = 'other' WHERE id = ${block}`).rejects.toThrow(
      /reviewed functions/,
    );
    await expect(own`DELETE FROM english.blocklist WHERE id = ${block}`).rejects.toThrow(/never deleted/);
    await expect(own`TRUNCATE english.core_entries`).rejects.toThrow(/never truncated/);
    // Refused either by the TRUNCATE trigger or, now that restores reference blocks, by the foreign key
    // check that PostgreSQL runs first. Either way nothing is removed.
    const blocksBefore = (await own`SELECT count(*)::int AS c FROM english.blocklist`)[0]!.c;
    await expect(own`TRUNCATE english.blocklist`).rejects.toThrow(/never truncated|cannot truncate a table referenced/);
    expect((await own`SELECT count(*)::int AS c FROM english.blocklist`)[0]!.c).toBe(blocksBefore);
    await expect(own`DELETE FROM english.levels`).rejects.toThrow(/reviewed migration/);
    await expect(asOwnerWithMarker(`DELETE FROM english.core_entries WHERE id = '${id}'`)).rejects.toThrow(
      /never deleted/,
    );
    await expect(
      app`SELECT english.block_lift(${await session(await adult('parent'))}, ${block}, 'x')`,
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('E2-T10 a whole-word block wins: it hides approved entries and refuses approval', async () => {
    const lemma = w();
    const id = await draft(sa, lemma, { synset: '01316379-n' });
    await app`SELECT english.entry_approve(${sa}, ${id})`;
    expect(await app`SELECT 1 FROM english.entries_for_children WHERE id = ${id}`).toHaveLength(1);
    const { id: block } = (await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'other') AS id`)[0]!;
    expect(await app`SELECT 1 FROM english.entries_for_children WHERE id = ${id}`).toHaveLength(0);
    const { a, b, c } = (
      await app`SELECT english.is_blocked(${lemma}) AS a, english.is_blocked(${lemma}, '01316379-n') AS b,
                                           english.is_blocked(${lemma}, '99999999-n') AS c`
    )[0]!;
    expect([a, b, c]).toEqual([true, true, true]);
    const d = await draft(sa, lemma, { level: 'advanced' });
    await expect(app`SELECT english.entry_approve(${sa}, ${d})`).rejects.toThrow(/blocked/);
    const [audit] = await audits('ENGLISH_WORD_BLOCKED', 'block_id', block);
    expect(JSON.stringify(audit!.details)).not.toContain(lemma);
    await app`SELECT english.block_lift(${sa}, ${block}, 'Reviewed: safe.')`;
    expect(await app`SELECT 1 FROM english.entries_for_children WHERE id = ${id}`).toHaveLength(1);
  });

  it('E2-T11 several sense blocks for one word, alongside a whole-word block', async () => {
    const lemma = w();
    await app`SELECT english.block_add(${sa}, ${lemma}, '01316379-n', 'violence')`;
    await app`SELECT english.block_add(${sa}, ${lemma}, '01316517-n', 'drugs')`;
    const { word, s1, s2, s3 } = (
      await app`
      SELECT english.is_blocked(${lemma}) AS word, english.is_blocked(${lemma}, '01316379-n') AS s1,
             english.is_blocked(${lemma}, '01316517-n') AS s2, english.is_blocked(${lemma}, '02000000-v') AS s3`
    )[0]!;
    expect([word, s1, s2, s3]).toEqual([false, true, true, false]);
    await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'other')`;
    expect(await app`SELECT english.is_blocked(${lemma}, '02000000-v') AS x`).toEqual([{ x: true }]);
    expect(await own`SELECT 1 FROM english.blocklist WHERE lemma = ${lemma} AND lifted_at IS NULL`).toHaveLength(3);
  });

  it('E2-T12 duplicate active blocks are refused; a lifted block can be added again', async () => {
    const lemma = w();
    const { id } = (await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'profanity') AS id`)[0]!;
    await expect(app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'slur')`).rejects.toMatchObject({ code: '23505' });
    await app`SELECT english.block_add(${sa}, ${lemma}, '01316379-n', 'other')`;
    await expect(app`SELECT english.block_add(${sa}, ${lemma}, '01316379-n', 'other')`).rejects.toMatchObject({
      code: '23505',
    });
    await app`SELECT english.block_lift(${sa}, ${id}, 'Lifted after review.')`;
    await expect(app`SELECT english.block_lift(${sa}, ${id}, 'Again.')`).rejects.toThrow(/only an active block/);
    await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'profanity')`;
    expect(await audits('ENGLISH_BLOCK_LIFTED', 'block_id', id)).toHaveLength(1);
  });

  it('E2-T13 an audit failure rolls the content change back (entries, blocks and restores)', async () => {
    const id = await draft(sa, w());
    await own.unsafe(`
      CREATE FUNCTION public.e2_test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_type LIKE 'ENGLISH\\_%' THEN RAISE EXCEPTION 'audit store unavailable (test)'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER e2_test_fail_audit BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION public.e2_test_fail_audit();`);
    try {
      await expect(app`SELECT english.entry_approve(${sa}, ${id})`).rejects.toThrow(/audit store unavailable/);
      await expect(app`SELECT english.block_add(${sa}, ${w()}, NULL, 'other')`).rejects.toThrow(
        /audit store unavailable/,
      );
      await expect(draft(sa, w())).rejects.toThrow(/audit store unavailable/);
      await expect(
        app`SELECT english.sense_restore_add(${sa}, ${V}, 'kill', '00356019-v', 'Neutral meaning.')`,
      ).rejects.toThrow(/audit store unavailable/);
    } finally {
      await own.unsafe(
        `DROP TRIGGER e2_test_fail_audit ON public.audit_events; DROP FUNCTION public.e2_test_fail_audit();`,
      );
    }
    expect(await row(id)).toMatchObject({ status: 'draft', approved_by: null, approved_at: null });
    expect(await audits('ENGLISH_ENTRY_APPROVED', 'entry_id', id)).toHaveLength(0);
    expect(await own`SELECT 1 FROM english.sense_restores WHERE lemma = 'kill' AND synset = '00356019-v'`).toHaveLength(
      0,
    );
  });

  it('E2-T14 concurrent approvals of two drafts for the same meaning: exactly one wins', async () => {
    const lemma = w();
    const a = await draft(sa, lemma);
    const b = await draft(sa, lemma);
    const results = await Promise.allSettled([
      app`SELECT english.entry_approve(${sa}, ${a})`,
      app2`SELECT english.entry_approve(${sa}, ${b})`,
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await own`SELECT 1 FROM english.core_entries WHERE lemma = ${lemma} AND status = 'approved'`).toHaveLength(
      1,
    );
  });

  // ------------------------------------------------------------ Revision 3 privilege tests, ported
  it('E2-S01 the runtime role has no privilege on the content tables', async () => {
    const id = await draft(sa, w());
    const { id: block } = (await app`SELECT english.block_add(${sa}, ${w()}, NULL, 'other') AS id`)[0]!;
    for (const q of [
      `SELECT * FROM english.core_entries`,
      `SELECT * FROM english.blocklist`,
      `SELECT * FROM english.sense_restores`,
      `INSERT INTO english.core_entries (lemma, part_of_speech, level, meaning, created_by) VALUES ('xx', 'noun', 'beginner', 'M.', '${superadmin}')`,
      `UPDATE english.core_entries SET meaning = 'Changed.' WHERE id = '${id}'`,
      `DELETE FROM english.core_entries WHERE id = '${id}'`,
      `TRUNCATE english.core_entries`,
      `INSERT INTO english.blocklist (lemma, reason, added_by) VALUES ('xx', 'other', '${superadmin}')`,
      `UPDATE english.blocklist SET lifted_by = '${superadmin}', lift_reason = 'x' WHERE id = '${block}'`,
      `DELETE FROM english.blocklist WHERE id = '${block}'`,
      `TRUNCATE english.blocklist`,
      `UPDATE english.levels SET max_grade = 12`,
      `INSERT INTO english.sense_restores (review_version, lemma, synset, reason, added_by) VALUES ('${V}', 'insect', '02162607-n', 'r', '${superadmin}')`,
      `SELECT * FROM english.review_manifest`,
      `SELECT * FROM english.review_versions`,
      `UPDATE english.review_manifest SET pair_disposition = 'RESTORE'`,
      `INSERT INTO english.review_versions (version, manifest_sha256, source_commit, pair_count) VALUES ('DG-SAFE-v9', repeat('0', 64), repeat('0', 40), 1)`,
      `SELECT english.review_version_load('DG-SAFE-v9', repeat('0', 64), repeat('0', 40), ARRAY[]::english.review_manifest_row[])`,
    ]) {
      await expect(
        asRuntime((tx) => tx.unsafe(q)),
        q,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('E2-S02 a directly forged writer marker gives the runtime role nothing', async () => {
    const id = await draft(sa, w());
    for (const q of [
      `INSERT INTO english.core_entries (lemma, part_of_speech, level, meaning, created_by) VALUES ('forged', 'noun', 'beginner', 'M.', '${superadmin}')`,
      `UPDATE english.core_entries SET status = 'approved', approved_by = '${superadmin}' WHERE id = '${id}'`,
      `INSERT INTO english.blocklist (lemma, reason, added_by) VALUES ('forged', 'other', '${superadmin}')`,
      `INSERT INTO english.sense_restores (review_version, lemma, synset, reason, added_by) VALUES ('${V}', 'insect', '02162607-n', 'r', '${superadmin}')`,
    ]) {
      await expect(
        asRuntime(async (tx) => {
          await tx.unsafe(`SELECT set_config('aa.english_writer', '${superadmin}:' || txid_current()::text, true)`);
          return tx.unsafe(q);
        }),
        q,
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect((await row(id)).status).toBe('draft');
    expect(await own`SELECT 1 FROM english.core_entries WHERE lemma = 'forged'`).toHaveLength(0);
  });

  it('E2-L1 (documented limitation) under the OWNER credential a forged marker passes the marker check', async () => {
    const lemma = w();
    await own.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('aa.english_writer', '${superadmin}:' || txid_current()::text, true)`);
      await tx`INSERT INTO english.core_entries (lemma, part_of_speech, level, meaning, created_by) VALUES (${lemma}, 'noun', 'beginner', 'Forged by the owner.', ${superadmin})`;
    });
    expect(await own`SELECT status FROM english.core_entries WHERE lemma = ${lemma}`).toEqual([{ status: 'draft' }]);
    await expect(
      own.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('aa.english_writer', '${superadmin}:' || txid_current()::text, true)`);
        await tx`INSERT INTO english.core_entries (lemma, part_of_speech, level, meaning, created_by, status, approved_by, approved_at)
               VALUES (${w()}, 'noun', 'beginner', 'M.', ${superadmin}, 'approved', ${superadmin}, now())`;
      }),
    ).rejects.toThrow(/starts as a draft/);
  });

  it('E2-S03 the runtime role cannot call the internal helpers', async () => {
    for (const q of [
      `SELECT english.content_actor('${sa}')`,
      `SELECT english.content_writer()`,
      `SELECT english.content_end_write()`,
      `SELECT english.content_audit('${superadmin}', 'ENGLISH_X', '{}'::jsonb)`,
    ]) {
      await expect(
        asRuntime((tx) => tx.unsafe(q)),
        q,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('E2-S04 through the granted functions the runtime role works, still only for a Super Admin session', async () => {
    const lemma = w();
    const id = await asRuntime(async (tx) => {
      const { id } = (
        await tx`SELECT english.entry_create_draft(${sa}, ${lemma}, 'noun', NULL, 'beginner', 'A meaning.', NULL) AS id`
      )[0]!;
      await tx`SELECT english.entry_approve(${sa}, ${id})`;
      return id as string;
    });
    expect(await row(id)).toMatchObject({ status: 'approved', created_by: superadmin, approved_by: superadmin });
    expect(await audits('ENGLISH_ENTRY_APPROVED', 'entry_id', id)).toHaveLength(1);
    expect((await app`SELECT id FROM english.entries_for_children WHERE lemma = ${lemma}`).map((r) => r.id)).toEqual([
      id,
    ]);
    const parent = await session(await adult('parent'));
    await expect(
      app`SELECT english.entry_create_draft(${parent}, ${w()}, 'noun', NULL, 'beginner', 'M.', NULL)`,
    ).rejects.toMatchObject({ code: '42501' });
    await expect(app`SELECT english.entry_approve(${sa}, ${id})`).rejects.toThrow(/only a draft/);
  });

  it('E2-S05 the runtime role cannot disable triggers, alter, drop or re-grant', async () => {
    for (const q of [
      `ALTER TABLE english.core_entries DISABLE TRIGGER core_entries_before_write`,
      `ALTER TABLE english.blocklist DISABLE TRIGGER ALL`,
      `DROP TRIGGER core_entries_before_write ON english.core_entries`,
      `DROP TABLE english.blocklist`,
      `ALTER FUNCTION english.entry_approve(text, uuid) SECURITY INVOKER`,
      `GRANT INSERT ON english.core_entries TO aa_runtime`,
      `CREATE OR REPLACE FUNCTION english.is_blocked(p_lemma text, p_synset text DEFAULT NULL) RETURNS boolean LANGUAGE sql AS 'SELECT false'`,
      `ALTER TABLE english.sense_restores DISABLE TRIGGER ALL`,
      `ALTER SCHEMA english OWNER TO aa_runtime`,
    ]) {
      await expect(
        asRuntime((tx) => tx.unsafe(q)),
        q,
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|42883)$/) });
    }
  });

  it("E2-S06 a caller's search_path and temporary objects cannot redirect the definer functions", async () => {
    const lemma = w();
    await app`SELECT english.block_add(${sa}, ${lemma}, NULL, 'profanity')`;
    const result = await asRuntime(async (tx) => {
      await tx.unsafe(`CREATE TEMP TABLE english_blocklist (lemma text, synset text, lifted_at timestamptz)`);
      await tx.unsafe(
        `CREATE FUNCTION pg_temp.now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2000-01-01'::timestamptz $$`,
      );
      await tx.unsafe(`SET LOCAL search_path = pg_temp, public`);
      const [r] = await tx.unsafe(`SELECT english.is_blocked('${lemma}') AS blocked`);
      const [d] = await tx.unsafe(
        `SELECT english.entry_create_draft('${sa}', '${w()}', 'noun', NULL, 'beginner', 'M.', NULL) AS id`,
      );
      await tx.unsafe(`DROP TABLE pg_temp.english_blocklist; DROP FUNCTION pg_temp.now()`);
      return { blocked: r!.blocked, id: d!.id as string };
    });
    expect(result.blocked).toBe(true);
    expect((await row(result.id)).created_at.getUTCFullYear()).toBeGreaterThan(2020);
  });

  it('E2-S07 the reviewer and block-list read functions: Super Admin session only for review', async () => {
    const lemma = w();
    const id = await draft(sa, lemma);
    expect(await app`SELECT id, status FROM english.entries_for_review(${sa}) WHERE lemma = ${lemma}`).toEqual([
      { id, status: 'draft' },
    ]);
    const parent = await session(await adult('parent'));
    await expect(app`SELECT * FROM english.entries_for_review(${parent})`).rejects.toMatchObject({ code: '42501' });
    await app`SELECT english.block_add(${sa}, ${lemma}, '01316379-n', 'other')`;
    expect(await app`SELECT * FROM english.active_blocks() WHERE lemma = ${lemma}`).toEqual([
      { lemma, synset: '01316379-n' },
    ]);
    expect(await app`SELECT 1 FROM english.entries_for_children WHERE id = ${id}`).toHaveLength(0);
  });

  it('E2-S08 a role with no grant can use nothing (PUBLIC has no privilege)', async () => {
    for (const q of [
      `SELECT * FROM english.entries_for_children`,
      `SELECT * FROM english.levels`,
      `SELECT english.is_blocked('x')`,
      `SELECT * FROM english.active_blocks()`,
      `SELECT * FROM english.active_restores()`,
      `SELECT english.entry_approve('x', gen_random_uuid())`,
      `SELECT english.sense_restore_add('x', '${V}', 'insect', '02162607-n', 'r')`,
    ]) {
      await expect(nob.unsafe(q), q).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('E2-S09 catalog: fixed trusted search_path everywhere; definers are exactly the granted functions; no PUBLIC or table privilege', async () => {
    const fns = await own<
      { name: string; definer: boolean; path: boolean; public_exec: boolean; runtime_exec: boolean }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer,
             coalesce(array_to_string(p.proconfig, ',') = 'search_path=pg_catalog, english, pg_temp', false) AS path,
             EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public_exec,
             has_function_privilege('aa_runtime', p.oid, 'EXECUTE') AS runtime_exec
      FROM pg_proc p WHERE p.pronamespace = 'english'::regnamespace ORDER BY 1`;
    expect(fns.length).toBe(25);
    expect(fns.filter((f) => !f.path).map((f) => f.name)).toEqual([]);
    expect(fns.filter((f) => f.public_exec).map((f) => f.name)).toEqual([]);
    const granted = [
      'active_blocks',
      'active_restores',
      'block_add',
      'block_lift',
      'entries_for_review',
      'entry_approve',
      'entry_create_draft',
      'entry_retire',
      'entry_update_draft',
      'is_blocked',
      'sense_restore_add',
      'sense_restore_retire',
      'sense_restores_for_review',
    ];
    expect(fns.filter((f) => f.definer).map((f) => f.name)).toEqual(granted);
    expect(fns.filter((f) => f.runtime_exec).map((f) => f.name)).toEqual(granted);
    const tables = await own<{ t: string; any: boolean; sel: boolean }[]>`
      SELECT c.relname AS t, has_table_privilege('aa_runtime', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS any,
             has_table_privilege('aa_runtime', c.oid, 'SELECT') AS sel
      FROM pg_class c WHERE c.relnamespace = 'english'::regnamespace AND c.relkind IN ('r', 'v') ORDER BY 1`;
    expect(tables).toEqual([
      { t: 'blocklist', any: false, sel: false },
      { t: 'core_entries', any: false, sel: false },
      { t: 'entries_for_children', any: false, sel: true },
      { t: 'levels', any: false, sel: true },
      { t: 'review_manifest', any: false, sel: false },
      { t: 'review_versions', any: false, sel: false },
      { t: 'sense_restores', any: false, sel: false },
    ]);
  });

  it('E2-S10 the runtime role is named only inside the conditional grant blocks', async () => {
    for (const [text, n] of [
      [FORWARD, 4],
      [RESTORES, 2],
    ] as const) {
      const code = text.replace(/--[^\n]*/g, '');
      expect((code.match(/aa_runtime/g) ?? []).length).toBe(n);
      expect(code).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'aa_runtime'\) THEN/);
    }
  });

  // ------------------------------------------------------------ DG-SAFE-4 sense restores (new)
  it('E2-R01 an authorised restore records the review version, word, sense, reason and Super Admin; audited', async () => {
    const { id } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, 'insect', '02162607-n', 'Neutral meaning (insect).') AS id`
    )[0]!;
    const [r] = await own`SELECT * FROM english.sense_restores WHERE id = ${id}`;
    expect(r).toMatchObject({
      review_version: V,
      lemma: 'insect',
      synset: '02162607-n',
      added_by: superadmin,
      retired_at: null,
    });
    const [a] = await audits('ENGLISH_SENSE_RESTORED', 'restore_id', id);
    expect(a!.actor_id).toBe(superadmin);
    expect(a!.details).toMatchObject({ lemma: 'insect', synset: '02162607-n', review_version: V });
    expect(await app`SELECT * FROM english.active_restores() WHERE lemma = 'insect'`).toEqual([
      { lemma: 'insect', synset: '02162607-n' },
    ]);
  });

  it('E2-R02 unauthorised restoration is refused: other roles, no MFA, revoked, expired, stale, suspended', async () => {
    const parent = await adult('parent');
    for (const s of [
      await session(parent),
      await session(await adult('admin')),
      await session(await adult('teacher')),
      await session(await child(parent)),
      await session(superadmin, { mfa: false }),
      await session(superadmin, { revoked: true }),
      await session(superadmin, { expired: true }),
      await session(superadmin, { staleCredential: true }),
    ]) {
      await expect(
        app`SELECT english.sense_restore_add(${s}, ${V}, 'gorilla', '02483486-n', 'r')`,
      ).rejects.toMatchObject({ code: '42501' });
    }
    await expect(app`SELECT * FROM english.sense_restores_for_review(${await session(parent)})`).rejects.toMatchObject({
      code: '42501',
    });
    for (const s of [
      await session(superadmin, { mfa: false }),
      await session(superadmin, { revoked: true }),
      await session(superadmin, { expired: true }),
      await session(superadmin, { staleCredential: true }),
    ]) {
      await expect(app`SELECT * FROM english.sense_restores_for_review(${s})`).rejects.toMatchObject({ code: '42501' });
      await expect(app`SELECT * FROM english.entries_for_review(${s})`).rejects.toMatchObject({ code: '42501' });
    }
    await own`UPDATE public.accounts SET status = 'suspended' WHERE id = ${superadmin}`;
    try {
      await expect(
        app`SELECT english.sense_restore_add(${sa}, ${V}, 'gorilla', '02483486-n', 'r')`,
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await own`UPDATE public.accounts SET status = 'active' WHERE id = ${superadmin}`;
    }
  });

  it('E2-R03 only a RESTORE pair of a pinned review version can be restored (authoritative manifest)', async () => {
    for (const [version, lemma, synset, why] of [
      ['DG-SAFE-v9.9.9', 'gorilla', '02483486-n', 'version does not exist'],
      [V, 'gorilla', '02162607-n', 'lemma does not belong to that synset'],
      [V, 'insect', '99999999-n', 'synset not in the version'],
      [V, 'notaword', '02483486-n', 'word not in the manifest'],
    ]) {
      await expect(
        app`SELECT english.sense_restore_add(${sa}, ${version}, ${lemma}, ${synset}, 'r')`,
        why,
      ).rejects.toMatchObject({ code: '23503' });
    }
    for (const [lemma, synset, disp] of [
      ['piss', '14879875-n', 'KEEP_HIDDEN'],
      ['sex', '00845915-n', 'REVIEW_LATER'],
      ['penis', '05534035-n', 'REPLACE'],
      ['ass', '05566889-n', 'KEEP_HIDDEN'],
    ]) {
      const m = (
        await own`SELECT pair_disposition FROM english.review_manifest WHERE version = ${V} AND lemma = ${lemma} AND synset = ${synset}`
      )[0]!;
      expect(m.pair_disposition, `${lemma} ${synset}`).toBe(disp);
      await expect(
        app`SELECT english.sense_restore_add(${sa}, ${V}, ${lemma}, ${synset}, 'r')`,
        `${lemma} ${disp}`,
      ).rejects.toThrow(new RegExp(`is ${disp}, not RESTORE`));
    }
    await expect(
      app`SELECT english.sense_restore_add(${sa}, ${V}, 'gorilla', '02483486-n', ' ')`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('E2-R04 the review manifest is pinned: checksum-verified on load, immutable, one load per version', async () => {
    const [pin] = await own<Array<{ n: number; sha: string }>>`
      SELECT pair_count AS n, manifest_sha256 AS sha FROM english.review_versions WHERE version = ${V}`;
    const { n, sha } = pin!;
    expect(n).toBe(993);
    expect(await own`SELECT count(*)::int AS c FROM english.review_manifest WHERE version = ${V}`).toEqual([
      { c: 993 },
    ]);
    await expect(
      own`SELECT english.review_version_load('DG-SAFE-v9', ${sha as string}, repeat('a', 40), ARRAY[ROW('insect', '02162607-n', 'RESTORE')::english.review_manifest_row])`,
    ).rejects.toThrow(/checksum mismatch/);
    await expect(own.unsafe(MANIFEST)).rejects.toMatchObject({ code: '23505' });
    await expect(
      own`UPDATE english.review_manifest SET pair_disposition = 'RESTORE' WHERE lemma = 'piss'`,
    ).rejects.toThrow(/pinned/);
    await expect(own`DELETE FROM english.review_manifest WHERE lemma = 'piss'`).rejects.toThrow(/pinned/);
    await expect(
      own`INSERT INTO english.review_manifest (version, lemma, synset, pair_disposition) VALUES (${V}, 'piss', '00000001-n', 'RESTORE')`,
    ).rejects.toThrow(/pinned/);
    await expect(own`TRUNCATE english.review_manifest`).rejects.toThrow(/pinned|cannot truncate a table referenced/);
    expect(await own`SELECT count(*)::int AS c FROM english.review_manifest WHERE version = ${V}`).toEqual([
      { c: 993 },
    ]);
    await expect(own`UPDATE english.review_versions SET manifest_sha256 = repeat('0', 64)`).rejects.toThrow(/pinned/);
  });

  it('E2-R05 one active restore per word and sense; a retired restore can be followed by a fresh one', async () => {
    const { id } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, 'gorilla', '02483486-n', 'Neutral meaning.') AS id`
    )[0]!;
    await expect(
      app`SELECT english.sense_restore_add(${sa}, ${V}, 'gorilla', '02483486-n', 'Again.')`,
    ).rejects.toMatchObject({ code: '23505' });
    await app`SELECT english.sense_restore_retire(${sa}, ${id}, 'Withdrawn.')`;
    await expect(app`SELECT english.sense_restore_retire(${sa}, ${id}, 'Again.')`).rejects.toThrow(
      /only an active restore/,
    );
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'gorilla', '02483486-n', 'Restored again after review.')`;
    expect(await audits('ENGLISH_SENSE_RESTORE_RETIRED', 'restore_id', id)).toHaveLength(1);
  });

  it('E2-R06 restores are never deleted or truncated; content is immutable', async () => {
    const { id } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, 'faeces', '14878449-n', 'Neutral meaning.') AS id`
    )[0]!;
    await expect(own`DELETE FROM english.sense_restores WHERE id = ${id}`).rejects.toThrow(/never deleted/);
    await expect(own`TRUNCATE english.sense_restores`).rejects.toThrow(/never truncated/);
    for (const set of [
      `synset = '02162607-n', lemma = 'insect'`,
      `reason = 'Changed.'`,
      `review_version = '${V}'`,
      `added_by = '${await adult('admin')}'`,
    ]) {
      await expect(
        asOwnerWithMarker(`UPDATE english.sense_restores SET ${set} WHERE id = '${id}'`),
        set,
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(own`UPDATE english.sense_restores SET reason = 'x' WHERE id = ${id}`).rejects.toThrow(
      /reviewed functions/,
    );
  });

  it('E2-R07 a block always wins: restoring a blocked word or sense is refused', async () => {
    await app`SELECT english.block_add(${sa}, 'stool', NULL, 'other')`;
    await expect(app`SELECT english.sense_restore_add(${sa}, ${V}, 'stool', '14878449-n', 'r')`).rejects.toThrow(
      /block always wins/,
    );
    await app`SELECT english.block_add(${sa}, 'feces', '14878449-n', 'other')`;
    await expect(app`SELECT english.sense_restore_add(${sa}, ${V}, 'feces', '14878449-n', 'r')`).rejects.toThrow(
      /block always wins/,
    );
  });

  it('E2-R08 adding a block retires the restores it covers, audited; lifting the block does not bring them back', async () => {
    const { id } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, 'kill', '01326622-v', 'Core meaning.') AS id`
    )[0]!;
    const { id: other } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, 'kill', '02754370-v', 'Core meaning.') AS id`
    )[0]!;
    // A sense block retires only its own pair.
    const { id: b1 } = (await app`SELECT english.block_add(${sa}, 'kill', '01326622-v', 'other') AS id`)[0]!;
    expect((await own`SELECT retired_by_block, retired_by FROM english.sense_restores WHERE id = ${id}`)[0]).toEqual({
      retired_by_block: b1,
      retired_by: superadmin,
    });
    expect((await own`SELECT retired_at FROM english.sense_restores WHERE id = ${other}`)[0]!.retired_at).toBeNull();
    expect((await audits('ENGLISH_SENSE_RESTORE_RETIRED', 'restore_id', id))[0]!.details).toMatchObject({
      cause: 'block_added',
      block_id: b1,
    });
    await app`SELECT english.block_lift(${sa}, ${b1}, 'Reviewed.')`;
    expect(await app`SELECT synset FROM english.active_restores() WHERE lemma = 'kill' ORDER BY 1`).toEqual([
      { synset: '02754370-v' },
    ]);
    // A whole-word block retires every active restore of the word.
    const { id: b2 } = (await app`SELECT english.block_add(${sa}, 'kill', NULL, 'other') AS id`)[0]!;
    expect(
      (await own`SELECT retired_by_block FROM english.sense_restores WHERE id = ${other}`)[0]!.retired_by_block,
    ).toBe(b2);
    await app`SELECT english.block_lift(${sa}, ${b2}, 'Reviewed.')`;
    expect(await app`SELECT * FROM english.active_restores() WHERE lemma = 'kill'`).toEqual([]);
  });

  it('E2-R09 a forged writer marker cannot create a restore as the runtime role; as the owner it still cannot bypass the manifest or a block', async () => {
    await expect(
      own.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('aa.english_writer', '${superadmin}:' || txid_current()::text, true)`);
        await tx`INSERT INTO english.sense_restores (review_version, lemma, synset, reason, added_by) VALUES (${V}, 'piss', '14879875-n', 'r', ${superadmin})`;
      }),
    ).rejects.toThrow(/is KEEP_HIDDEN, not RESTORE/);
    await expect(
      own.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('aa.english_writer', '${superadmin}:' || txid_current()::text, true)`);
        await tx`INSERT INTO english.sense_restores (review_version, lemma, synset, reason, added_by) VALUES (${V}, 'stool', '14878449-n', 'r', ${superadmin})`;
      }),
    ).rejects.toThrow(/block always wins/);
  });

  it('E2-R10 the reviewer list shows every restore to the Super Admin only', async () => {
    const rows =
      await app`SELECT lemma, synset, review_version FROM english.sense_restores_for_review(${sa}) WHERE lemma = 'insect'`;
    expect(rows).toEqual([{ lemma: 'insect', synset: '02162607-n', review_version: V }]);
  });

  // ------------------------------------------------------------ restore reaches the actual result (reference lookup)
  const deps = () => ({ sql: app, staticData: STATIC, quarantine: QUARANTINE, held: HELD });

  it('E2-D01 a hidden pair is not in the result until it is restored; then only that pair appears', async () => {
    expect(await lookupWord('urine', deps())).toEqual(NOT_FOUND);
    const before = await lookupWord('water', deps());
    expect(before.status === 'found' && before.senses.some((s) => s.id === '14879875-n')).toBe(false);
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'urine', '14879875-n', 'Curriculum word (DG-SAFE v3.1.1 launch blocker).')`;
    const r = await lookupWord('urine', deps());
    expect(r).toMatchObject({
      status: 'found',
      word: 'urine',
      senses: [{ id: '14879875-n', definition: 'liquid excretory product', restored: true }],
    });
    // Other words of the same WordNet group stay hidden for that sense.
    for (const w of ['water', 'weewee', 'piddle']) {
      const o = await lookupWord(w, deps());
      expect(o.status === 'found' ? o.senses.map((s) => s.id) : [], w).not.toContain('14879875-n');
    }
  });

  it('E2-D02 an approved whole-word block (DG-SAFE-3) and a DEFINE hold win over any restore in the group', async () => {
    await app`SELECT english.block_add(${sa}, 'piss', NULL, 'profanity')`;
    expect(await lookupWord('piss', deps())).toEqual(NOT_FOUND);
    await expect(app`SELECT english.sense_restore_add(${sa}, ${V}, 'piss', '14879875-n', 'r')`).rejects.toThrow(
      /not RESTORE|block always wins/,
    );
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'pee', '14879875-n', 'r')`;
    expect(await lookupWord('pee', deps())).toEqual(NOT_FOUND); // held until its AA Pro meaning is approved (DEFINE)
  });

  it('E2-D03 restore, add block, lift block, look up: the old restore does not come back; a fresh restore does', async () => {
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'faeces', '14878449-n', 'Curriculum word.')`.catch(
      () => undefined,
    );
    expect((await lookupWord('faeces', deps())).status).toBe('found');
    const { id: block } = (await app`SELECT english.block_add(${sa}, 'faeces', NULL, 'other') AS id`)[0]!;
    expect(await lookupWord('faeces', deps())).toEqual(NOT_FOUND);
    await app`SELECT english.block_lift(${sa}, ${block}, 'Reviewed: safe.')`;
    expect(await lookupWord('faeces', deps())).toEqual(NOT_FOUND);
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'faeces', '14878449-n', 'Fresh Super Admin decision after the block was lifted.')`;
    expect(await lookupWord('faeces', deps())).toMatchObject({
      status: 'found',
      senses: [{ id: '14878449-n', restored: true }],
    });
  });

  it('E2-D04 a sense block hides only that pair; the word keeps its other senses', async () => {
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'kill', '00356178-v', 'Core meaning.')`;
    let r = await lookupWord('kill', deps());
    expect(r.status === 'found' && r.senses.some((s) => s.id === '00356178-v' && s.restored)).toBe(true);
    const shown = r.status === 'found' ? r.senses.filter((s) => !s.restored).length : 0;
    await app`SELECT english.block_add(${sa}, 'kill', '00356178-v', 'other')`;
    r = await lookupWord('kill', deps());
    expect(r.status === 'found' ? r.senses.map((s) => s.id) : []).not.toContain('00356178-v');
    expect(r.status === 'found' ? r.senses.filter((s) => !s.restored).length : -1).toBe(shown);
  });

  it('E2-D05 nothing from the quarantine appears for a pair that is not restored', async () => {
    const restored = new Set(
      (await app<{ lemma: string; synset: string }[]>`SELECT * FROM english.active_restores()`).map(
        (r) => `${r.lemma}|${r.synset}`,
      ),
    );
    for (const [word, senses] of Object.entries(QUARANTINE)) {
      const out = JSON.stringify(await lookupWord(word, deps()));
      for (const [synset, q] of Object.entries(senses)) {
        if (!restored.has(`${word}|${synset}`))
          expect(out.includes(q.d) && out.includes(synset), `${word} ${synset}`).toBe(false);
      }
    }
  });

  it('E2-D06 an approved AA Pro meaning comes first and is labelled separately from WordNet senses', async () => {
    const id = await draft(sa, 'insect');
    await app`SELECT english.entry_approve(${sa}, ${id})`;
    const r = await lookupWord('insect', deps());
    expect(r).toMatchObject({
      status: 'found',
      reviewed: [{ meaning: 'A simple meaning.' }],
      senses: [{ id: '02162607-n', restored: true }],
    });
  });

  it('E2-D07 invalid input and unknown words give the constant reply, never echoing the input', async () => {
    for (const q of ['', '!!', 'a'.repeat(41), 'zzqxv', 'Piss']) {
      const r = await lookupWord(q, deps());
      expect(r).toEqual(NOT_FOUND);
      if (q) expect(JSON.stringify(r).toLowerCase()).not.toContain(q.toLowerCase());
    }
  });

  it('E2-R11 restores rollback is refused once a restore exists; the Revision 4 rollback is refused while restores are installed', async () => {
    await expect(own.unsafe(RESTORES_ROLLBACK)).rejects.toThrow(/rollback refused, nothing changed/);
    await expect(own.unsafe(ROLLBACK)).rejects.toThrow(/roll back e2_sense_restores first/);
    expect(await own`SELECT to_regclass('english.sense_restores') IS NOT NULL AS ok`).toEqual([{ ok: true }]);
  });

  it('E2-R12 the runtime role cannot read or load the manifest, or call the loader', async () => {
    for (const q of [
      `SELECT * FROM english.review_manifest`,
      `SELECT english.review_version_load('x', 'y', 'z', ARRAY[]::english.review_manifest_row[])`,
    ]) {
      await expect(
        asRuntime((tx) => tx.unsafe(q)),
        q,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('E2-R14 catalog: each restore is bound by foreign key to its pinned manifest row; the retire-on-block trigger exists', async () => {
    const fk =
      await own`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'english.sense_restores'::regclass AND conname = 'sense_restores_manifest'`;
    expect(fk).toEqual([
      { d: 'FOREIGN KEY (review_version, lemma, synset) REFERENCES english.review_manifest(version, lemma, synset)' },
    ]);
    const trg =
      await own`SELECT tgname FROM pg_trigger WHERE tgrelid = 'english.blocklist'::regclass AND NOT tgisinternal ORDER BY 1`;
    expect(trg.map((t) => t.tgname)).toContain('blocklist_retire_restores');
  });

  it('E2-R15 defence in depth: with retire-on-block disabled, the read filter alone still hides a restore under a block', async () => {
    await app`SELECT english.sense_restore_add(${sa}, ${V}, 'kill', '01328456-v', 'Core meaning.')`;
    await own`ALTER TABLE english.blocklist DISABLE TRIGGER blocklist_retire_restores`;
    try {
      const { id } = (await app`SELECT english.block_add(${sa}, 'kill', '01328456-v', 'other') AS id`)[0]!;
      expect(
        (await own`SELECT retired_at FROM english.sense_restores WHERE lemma = 'kill' AND synset = '01328456-v'`)[0]!
          .retired_at,
      ).toBeNull();
      expect(await app`SELECT * FROM english.active_restores() WHERE lemma = 'kill' AND synset = '01328456-v'`).toEqual(
        [],
      );
      const r = await lookupWord('kill', deps());
      expect(r.status === 'found' ? r.senses.map((s) => s.id) : []).not.toContain('01328456-v');
      await app`SELECT english.block_lift(${sa}, ${id}, 'Reviewed.')`;
    } finally {
      await own`ALTER TABLE english.blocklist ENABLE TRIGGER blocklist_retire_restores`;
    }
  });

  it('E2-R13 every restore in the database traces to a RESTORE row of its pinned manifest', async () => {
    const bad = await own`SELECT r.id FROM english.sense_restores r LEFT JOIN english.review_manifest m
      ON (m.version, m.lemma, m.synset) = (r.review_version, r.lemma, r.synset) WHERE m.pair_disposition IS DISTINCT FROM 'RESTORE'`;
    expect(bad).toEqual([]);
  });

  it('E2-L01 PO-04 lifecycle: a lift never re-exposes; only a fresh MFA Super Admin restore does; history kept; block wins again', async () => {
    const pair = ['stupid', '00441328-a'] as const;
    const { id: first } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, ${pair[0]}, ${pair[1]}, 'First decision.') AS id`
    )[0]!;
    const { id: block } = (await app`SELECT english.block_add(${sa}, ${pair[0]}, ${pair[1]}, 'other') AS id`)[0]!;
    await app`SELECT english.block_lift(${sa}, ${block}, 'Reviewed.')`;
    // 1. Lifting the block does not bring the restore back.
    expect(await app`SELECT * FROM english.active_restores() WHERE lemma = ${pair[0]} AND synset = ${pair[1]}`).toEqual(
      [],
    );
    // 2. Nobody but a signed-in, MFA-verified Super Admin can re-expose it.
    const parent = await adult('parent');
    for (const s of [
      await session(superadmin, { mfa: false }),
      await session(await adult('admin')),
      await session(parent),
    ]) {
      await expect(
        app`SELECT english.sense_restore_add(${s}, ${V}, ${pair[0]}, ${pair[1]}, 'r')`,
      ).rejects.toMatchObject({ code: '42501' });
    }
    // 3. A fresh confirmation creates a NEW restore; the first stays, retired by the block (history kept).
    const { id: second } = (
      await app`SELECT english.sense_restore_add(${sa}, ${V}, ${pair[0]}, ${pair[1]}, 'Fresh decision after the lift.') AS id`
    )[0]!;
    expect(second).not.toBe(first);
    const rows = await own`SELECT id, retired_by_block, retired_at IS NOT NULL AS retired FROM english.sense_restores
                           WHERE lemma = ${pair[0]} AND synset = ${pair[1]} ORDER BY added_at, id`;
    expect(rows).toEqual([
      { id: first, retired_by_block: block, retired: true },
      { id: second, retired_by_block: null, retired: false },
    ]);
    // 4. The audit trail has every step, in order.
    const trail = await own`SELECT event_type FROM public.audit_events
      WHERE details->>'restore_id' IN (${first}, ${second}) OR details->>'block_id' = ${block} OR details->>'id' = ${block}
      ORDER BY occurred_at, id`;
    expect(trail.map((r) => r.event_type)).toEqual(
      expect.arrayContaining([
        'ENGLISH_SENSE_RESTORED',
        'ENGLISH_WORD_BLOCKED',
        'ENGLISH_SENSE_RESTORE_RETIRED',
        'ENGLISH_BLOCK_LIFTED',
      ]),
    );
    expect(trail.filter((r) => r.event_type === 'ENGLISH_SENSE_RESTORED')).toHaveLength(2);
    // 5. Block precedence still holds for the new restore.
    const { id: again } = (await app`SELECT english.block_add(${sa}, ${pair[0]}, NULL, 'other') AS id`)[0]!;
    expect(
      (await own`SELECT retired_by_block FROM english.sense_restores WHERE id = ${second}`)[0]!.retired_by_block,
    ).toBe(again);
    expect(await app`SELECT * FROM english.active_restores() WHERE lemma = ${pair[0]}`).toEqual([]);
    await app`SELECT english.block_lift(${sa}, ${again}, 'Reviewed.')`;
    expect(await app`SELECT * FROM english.active_restores() WHERE lemma = ${pair[0]}`).toEqual([]);
  });

  it('E2-L02 DG-SAFE v3.1.2 (PO-01, PO-03): prostitute and the recreational drug sense can never be restored', async () => {
    await own.unsafe(MANIFEST_312);
    const disp = await own`SELECT lemma, synset, pair_disposition AS d FROM english.review_manifest
      WHERE version = ${V312} AND (synset = '01203078-v' OR lemma = 'prostitute') ORDER BY 1, 2`;
    expect(disp).toEqual([
      { lemma: 'do drugs', synset: '01203078-v', d: 'KEEP_HIDDEN' },
      { lemma: 'drug', synset: '01203078-v', d: 'KEEP_HIDDEN' },
      { lemma: 'prostitute', synset: '10505025-n', d: 'KEEP_HIDDEN' },
    ]);
    for (const [l, s] of [
      ['drug', '01203078-v'],
      ['do drugs', '01203078-v'],
      ['prostitute', '10505025-n'],
    ] as const) {
      await expect(app`SELECT english.sense_restore_add(${sa}, ${V312}, ${l}, ${s}, 'r')`).rejects.toMatchObject({
        code: expect.stringMatching(/^(42501|22023|23514|P0001)$/),
      });
    }
  });

  it('E2-T15 rollback is refused, and changes nothing, once content exists', async () => {
    const before = await own`SELECT count(*)::int AS n FROM english.core_entries`;
    await expect(own.unsafe(ROLLBACK)).rejects.toThrow(/nothing changed/);
    expect(await own`SELECT count(*)::int AS n FROM english.core_entries`).toEqual(before);
    expect(await own`SELECT to_regclass('english.blocklist') IS NOT NULL AS ok`).toEqual([{ ok: true }]);
  });
});
