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
const PENIS_AA_PRO =
  "The part of a male's body used for passing urine. When grown up, it is also part of the body used to make babies.";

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

  it('X05 PO-19 penis: the WordNet meaning can never be restored; only the reviewed AA Pro meaning appears', async () => {
    await expect(restore('penis', '05534035-n', 'r')).rejects.toThrow(/not RESTORE|REPLACE/);
    const [entry] = await app<{ id: string }[]>`SELECT english.entry_create_draft(${sa}, 'penis', 'noun', '05534035-n',
      'intermediate', ${PENIS_AA_PRO}, NULL) AS id`;
    expect(await lookupWord('penis', deps())).toEqual(NOT_FOUND); // a draft is never shown
    await app`SELECT english.entry_approve(${sa}, ${entry!.id})`;
    const r = await lookupWord('penis', deps());
    expect(r).toEqual({
      status: 'found',
      word: 'penis',
      reviewed: [{ part_of_speech: 'noun', level: 'intermediate', meaning: PENIS_AA_PRO, example: null }],
      senses: [],
    });
    for (const w of ['member', 'phallus']) expect(await senseIds(w), w).not.toContain('05534035-n');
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
