/**
 * PROPOSAL EVIDENCE ONLY: PO-15 to PO-19 (approved 29 Dec 2026), exact-pair implementation evidence.
 * Own throwaway database, same non-superuser model as e2EnglishContent.rev5.test.ts: E-2 Revision 5, sense
 * restores rev 3 and the DG-SAFE v3.1.3 review manifest (unchanged in v3.1.4), with the real v3.1.4 data for
 * the words involved (fixtures/po15_19_*). The approvals do not activate anything by themselves (X00); each takes
 * effect only through E-2 by a signed-in, MFA-verified Super Admin, and only for its exact pair (X01-X05).
 * Nothing here is a migration or runs outside throwaway databases.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../../scripts/db-migrate.mjs';
import { lookupWord, NOT_FOUND, type Quarantine, type StaticData } from './dictionaryLookup.reference';

type Sql = postgres.Sql<Record<string, unknown>>;
const draft = (f: string) => readFileSync(new URL(`../../../db/drafts/${f}`, import.meta.url), 'utf8');
const FORWARD = draft('e2_english_content.PROPOSED.rev5.sql');
const RESTORES = draft('e2_sense_restores.PROPOSED.rev3.sql');
const MANIFEST = draft('dgsafe_v3.1.3_review_manifest.data.PROPOSED.sql');
const V = 'DG-SAFE-v3.1.3';
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const STATIC: StaticData = fixture('po15_19_static_v3.1.4.json');
const QUARANTINE: Quarantine = fixture('po15_19_quarantine_v3.1.4.SERVER_ONLY.json');
const HELD = new Set(['pee']); // the DEFINE holds among these words (DG-SAFE v3.1.4 DEFINE_proposals.csv)
// PO-38 (approved 31 Dec 2026): the AA Pro wording for (penis, 05534035-n), by age band. E-2 levels carry the DG-2
// guidance grades: beginner 1-3 and intermediate 4-6 (Primary, grades 1-6), advanced 7-12 (Advanced, grades 7-12).
const PENIS_PRIMARY =
  'The penis is an external part of the male body. Urine (wee) leaves the body through it. It is a private part of the body.';
const PENIS_ADVANCED = `${PENIS_PRIMARY} It is also part of the male reproductive system.`;
const PENIS_BY_LEVEL: Record<string, string> = {
  beginner: PENIS_PRIMARY,
  intermediate: PENIS_PRIMARY,
  advanced: PENIS_ADVANCED,
};

const adminUrl = process.env.DATABASE_URL ?? '';
if (!adminUrl) throw new Error('Set DATABASE_URL to a Postgres admin connection (throwaway server only).');
const dbName = `aa_e2c_${randomBytes(5).toString('hex')}`;
const dbUrl = (() => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();
const client = (role: string) =>
  postgres(dbUrl, {
    max: 2,
    onnotice: () => {},
    connection: { role } as unknown as postgres.Options<Record<string, never>>['connection'],
  });
let admin: Sql, own: Sql, app: Sql, sa: string, saNoMfa: string;

async function session(account: string, mfa = true) {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token, 'utf8').digest();
  await own`INSERT INTO public.sessions (id_hash, account_id, credential_version, idle_expires_at, absolute_expires_at, mfa_verified_at)
    VALUES (${hash}, ${account}, 1, now() + interval '30 minutes', now() + interval '8 hours', ${mfa ? own`now()` : null})`;
  return token;
}
const deps = () => ({ sql: app, staticData: STATIC, quarantine: QUARANTINE, held: HELD });
const senseIds = async (w: string) => {
  const r = await lookupWord(w, deps());
  return r.status === 'found' ? r.senses.map((s) => s.id) : [];
};
const restore = (lemma: string, synset: string, why: string) =>
  app`SELECT english.sense_restore_add(${sa}, ${V}, ${lemma}, ${synset}, ${why})`;

beforeAll(async () => {
  admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  for (const r of ['aa_e2_owner', 'aa_runtime', 'aa_e2_nobody']) {
    await admin.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
      CREATE ROLE ${r} NOLOGIN NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS; END IF; END $$`);
  }
  await admin.unsafe(`CREATE DATABASE ${dbName} OWNER aa_e2_owner`);
  own = client('aa_e2_owner');
  app = client('aa_runtime');
  await migrate(own);
  await own.unsafe(FORWARD);
  await own.unsafe(RESTORES);
  await own.unsafe(MANIFEST);
  const [saRow] = await own<{ id: string }[]>`INSERT INTO public.accounts (role, status, email, display_name)
    VALUES ('superadmin', 'active', ${`sa-${randomBytes(3).toString('hex')}@example.com`}, 'Test superadmin') RETURNING id`;
  sa = await session(saRow!.id);
  saNoMfa = await session(saRow!.id, false);
}, 120_000);
afterAll(async () => {
  await Promise.all([own?.end(), app?.end()]);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe('PO-15 to PO-19: exact-pair evidence (approved, not active)', () => {
  it('X00 the manifest holds the exact dispositions; the approvals alone change nothing for a child', async () => {
    const m = await own<{ lemma: string; synset: string; d: string }[]>`
      SELECT lemma, synset, pair_disposition AS d FROM english.review_manifest WHERE version = ${V}
        AND (lemma, synset) IN (('insect','02162607-n'),('gorilla','02483486-n'),('urine','14879875-n'),('faeces','14878449-n'),('penis','05534035-n'),('piss','14879875-n'))
      ORDER BY 1`;
    expect(m).toEqual([
      { lemma: 'faeces', synset: '14878449-n', d: 'RESTORE' },
      { lemma: 'gorilla', synset: '02483486-n', d: 'RESTORE' },
      { lemma: 'insect', synset: '02162607-n', d: 'RESTORE' },
      { lemma: 'penis', synset: '05534035-n', d: 'REPLACE' },
      { lemma: 'piss', synset: '14879875-n', d: 'KEEP_HIDDEN' },
      { lemma: 'urine', synset: '14879875-n', d: 'RESTORE' },
    ]);
    for (const w of ['insect', 'gorilla', 'urine', 'faeces', 'penis'])
      expect(await lookupWord(w, deps()), w).toEqual(NOT_FOUND);
    // A Super Admin without the security-code step cannot act on them.
    await expect(
      app`SELECT english.sense_restore_add(${saNoMfa}, ${V}, 'insect', '02162607-n', 'r')`,
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('X01 PO-15 insect: only the animal pair 02162607-n appears', async () => {
    await restore('insect', '02162607-n', 'PO-15 (approved 29 Dec 2026).');
    const r = await lookupWord('insect', deps());
    expect(r).toMatchObject({
      status: 'found',
      senses: [{ id: '02162607-n', definition: 'small air-breathing arthropod', restored: true }],
    });
    expect(r.status === 'found' && r.senses).toHaveLength(1); // the insult meaning 10811668-n is not there
  });

  it('X02 PO-16 gorilla: only the animal pair 02483486-n appears', async () => {
    await restore('gorilla', '02483486-n', 'PO-16 (approved 29 Dec 2026).');
    expect(await senseIds('gorilla')).toEqual(['02483486-n']);
  });

  it('X03 PO-17 urine: only (urine, 14879875-n); piss and every other member of the group stay hidden', async () => {
    await restore('urine', '14879875-n', 'PO-17 (approved 29 Dec 2026).');
    expect(await senseIds('urine')).toEqual(['14879875-n']);
    await expect(restore('piss', '14879875-n', 'r')).rejects.toThrow(/not RESTORE|KEEP_HIDDEN|block/);
    expect(await lookupWord('piss', deps())).toEqual(NOT_FOUND);
    expect(await lookupWord('pee', deps())).toEqual(NOT_FOUND); // DEFINE hold
    expect(await lookupWord('weewee', deps())).toEqual(NOT_FOUND);
    for (const w of ['piddle', 'water']) expect(await senseIds(w), w).not.toContain('14879875-n');
    expect((await senseIds('water')).length).toBeGreaterThan(0); // its other, child-safe meanings are unchanged
  });

  it('X04 PO-18 faeces: only (faeces, 14878449-n); feces, stool, ordure, dejection and the rest stay hidden', async () => {
    await restore('faeces', '14878449-n', 'PO-18 (approved 29 Dec 2026).');
    expect(await senseIds('faeces')).toEqual(['14878449-n']);
    for (const w of ['feces', 'faecal matter', 'fecal matter', 'ordure'])
      expect(await lookupWord(w, deps()), w).toEqual(NOT_FOUND);
    for (const w of ['stool', 'dejection']) expect(await senseIds(w), w).not.toContain('14878449-n');
  });

  it('X05 PO-19/PO-38 penis: never the WordNet meaning; only the approved AA Pro wording, shown by age band', async () => {
    await expect(restore('penis', '05534035-n', 'r')).rejects.toThrow(/not RESTORE|REPLACE/);
    const ids: string[] = [];
    for (const [level, meaning] of Object.entries(PENIS_BY_LEVEL)) {
      const [entry] = await app<
        { id: string }[]
      >`SELECT english.entry_create_draft(${sa}, 'penis', 'noun', '05534035-n',
        ${level}, ${meaning}, NULL) AS id`;
      ids.push(entry!.id);
    }
    expect(await lookupWord('penis', deps())).toEqual(NOT_FOUND); // drafts are never shown
    // Content governance: only an MFA-verified Super Admin approves; nobody else can.
    await expect(app`SELECT english.entry_approve(${saNoMfa}, ${ids[0]!})`).rejects.toThrow();
    for (const id of ids) await app`SELECT english.entry_approve(${sa}, ${id})`;
    const r = await lookupWord('penis', deps());
    expect(r).toEqual({
      status: 'found',
      word: 'penis',
      reviewed: [
        { part_of_speech: 'noun', level: 'advanced', meaning: PENIS_ADVANCED, example: null },
        { part_of_speech: 'noun', level: 'beginner', meaning: PENIS_PRIMARY, example: null },
        { part_of_speech: 'noun', level: 'intermediate', meaning: PENIS_PRIMARY, example: null },
      ],
      senses: [],
    });
    // Age-band presentation: a child's grade picks the level whose DG-2 grade range contains it.
    const bands = await app<{ level: string; min_grade: number; max_grade: number }[]>`
      SELECT level, min_grade, max_grade FROM english.levels ORDER BY position`;
    const forGrade = (g: number) => {
      const lv = bands.find((b) => g >= b.min_grade && g <= b.max_grade)!.level;
      return (r as { reviewed: { level: string; meaning: string }[] }).reviewed.find((x) => x.level === lv)!.meaning;
    };
    for (const g of [1, 2, 3, 4, 5, 6]) expect(forGrade(g), `grade ${g}`).toBe(PENIS_PRIMARY);
    for (const g of [7, 8, 9, 10, 11, 12]) expect(forGrade(g), `grade ${g}`).toBe(PENIS_ADVANCED);
    for (const g of [1, 6]) expect(forGrade(g)).not.toContain('reproductive');
    // Never the WordNet meaning, never the other group members.
    for (const w of ['member', 'phallus']) expect(await senseIds(w), w).not.toContain('05534035-n');
    expect(await lookupWord('phallus', deps())).toEqual(NOT_FOUND);
    expect(JSON.stringify(r)).not.toContain('male sex organ');
  });

  it('X06 nothing else from the quarantine is exposed after all five decisions', async () => {
    const allowed = new Set(['insect|02162607-n', 'gorilla|02483486-n', 'urine|14879875-n', 'faeces|14878449-n']);
    for (const [word, senses] of Object.entries(QUARANTINE)) {
      const out = await senseIds(word);
      for (const synset of Object.keys(senses)) {
        if (!allowed.has(`${word}|${synset}`)) expect(out, `${word} ${synset}`).not.toContain(synset);
      }
    }
    const active = await app<
      { lemma: string; synset: string }[]
    >`SELECT lemma, synset FROM english.active_restores() ORDER BY 1`;
    expect(active.map((a) => `${a.lemma}|${a.synset}`)).toEqual([...allowed].sort());
  });
});
