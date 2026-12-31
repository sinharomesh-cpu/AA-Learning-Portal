// PROPOSAL evidence: failure injection for E-2 Revision 4 and the sense-restores design.
// Each case weakens one control in a COPY of the proposed SQL and runs the proposal suite against it.
// A case passes only if at least one test fails (the weakness is caught). Any surviving case fails the run.
// Usage: DATABASE_URL=<admin url of a throwaway server> node tests/proposals/e2/failure_injection.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../../../', import.meta.url).pathname;
const FWD = join(root, 'db/drafts/e2_english_content.PROPOSED.rev5.sql');
const RES = join(root, 'db/drafts/e2_sense_restores.PROPOSED.rev3.sql');
const fwd = readFileSync(FWD, 'utf8');
const res = readFileSync(RES, 'utf8');

const definerOf = (text, fn) => {
  const i = text.indexOf(`CREATE FUNCTION ${fn}(`);
  const j = text.indexOf('SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp', i);
  if (i < 0 || j < 0) throw new Error(`no definer clause for ${fn}`);
  return [i, j];
};
const replaceOnce = (text, a, b) => {
  if (!text.includes(a)) throw new Error(`mutation anchor not found: ${a.slice(0, 60)}`);
  return text.replace(a, b);
};
const cases = [
  [
    'F01 definer removed from a write function',
    'fwd',
    (t) => {
      const [, j] = definerOf(t, 'english.entry_create_draft');
      return (
        t.slice(0, j) +
        'SET search_path = pg_catalog, english, pg_temp' +
        t.slice(j + 'SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp'.length)
      );
    },
  ],
  [
    'F02 fixed search_path removed from a definer',
    'fwd',
    (t) => {
      const [, j] = definerOf(t, 'english.is_blocked');
      return (
        t.slice(0, j) +
        'SECURITY DEFINER' +
        t.slice(j + 'SECURITY DEFINER SET search_path = pg_catalog, english, pg_temp'.length)
      );
    },
  ],
  [
    'F03 SELECT on the block list granted to the runtime role',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        '    GRANT USAGE ON SCHEMA english TO aa_runtime;',
        '    GRANT USAGE ON SCHEMA english TO aa_runtime;\n    GRANT SELECT ON english.blocklist TO aa_runtime;',
      ),
  ],
  [
    'F04 PUBLIC EXECUTE revoke removed',
    'fwd',
    (t) => replaceOnce(t, 'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA english FROM PUBLIC;', ''),
  ],
  [
    'F05 audit helper granted to the runtime role',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        '    GRANT USAGE ON SCHEMA english TO aa_runtime;',
        '    GRANT USAGE ON SCHEMA english TO aa_runtime;\n    GRANT EXECUTE ON FUNCTION english.content_audit(uuid, text, jsonb) TO aa_runtime;',
      ),
  ],
  [
    'F06 MFA check removed from the actor',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        "    AND s.mfa_verified_at IS NOT NULL\n    AND a.role = 'superadmin' AND a.status = 'active'\n  FOR SHARE",
        "    AND a.role = 'superadmin' AND a.status = 'active'\n  FOR SHARE",
      ),
  ],
  [
    'F07 content freeze reduced to the meaning only',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        '(NEW.part_of_speech, NEW.wordnet_synset, NEW.level, NEW.meaning, NEW.example)\n     IS DISTINCT FROM (OLD.part_of_speech, OLD.wordnet_synset, OLD.level, OLD.meaning, OLD.example)',
        '(NEW.meaning) IS DISTINCT FROM (OLD.meaning)',
      ),
  ],
  [
    'F08 whole-word precedence broken',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        'AND (b.synset IS NULL OR (p_synset IS NOT NULL AND b.synset = p_synset))',
        'AND (p_synset IS NOT NULL AND b.synset = p_synset OR p_synset IS NULL AND b.synset IS NULL)',
      ),
  ],
  [
    'F09 approval audit event renamed',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        "  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_APPROVED',",
        "  PERFORM english.content_audit(actor, 'ENGLISH_ENTRY_APPROVED_X',",
      ),
  ],
  [
    'F10 REVOKE CREATE on public removed',
    'fwd',
    (t) => replaceOnce(t, 'REVOKE CREATE ON SCHEMA public FROM PUBLIC;', ''),
  ],
  [
    'F11 CREATE on the english schema granted to the runtime role',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        '    GRANT USAGE ON SCHEMA english TO aa_runtime;',
        '    GRANT USAGE, CREATE ON SCHEMA english TO aa_runtime;',
      ),
  ],
  [
    'F12 restores: block check removed from the trigger',
    'res',
    (t) =>
      replaceOnce(
        t,
        "    IF english.is_blocked(NEW.lemma, NEW.synset) THEN\n      RAISE EXCEPTION 'this word or sense is blocked; a block always wins' USING ERRCODE = 'check_violation';\n    END IF;\n",
        '',
      ),
  ],
  [
    'F13 restores: active list no longer filtered by blocks',
    'res',
    (t) =>
      replaceOnce(
        t,
        'WHERE r.retired_at IS NULL AND NOT english.is_blocked(r.lemma, r.synset)',
        'WHERE r.retired_at IS NULL',
      ),
  ],
  [
    'F14 restores: MFA check removed from the reviewer list',
    'res',
    (t) =>
      replaceOnce(
        t,
        "AND s.credential_version = a.credential_version AND s.mfa_verified_at IS NOT NULL\n    AND a.role = 'superadmin' AND a.status = 'active';\n  IF ok IS NULL THEN\n    RAISE EXCEPTION 'only the Super Admin can review sense restores'",
        "AND s.credential_version = a.credential_version\n    AND a.role = 'superadmin' AND a.status = 'active';\n  IF ok IS NULL THEN\n    RAISE EXCEPTION 'only the Super Admin can review sense restores'",
      ),
  ],
  [
    'F15 restores: DELETE allowed',
    'res',
    (t) =>
      replaceOnce(
        t,
        "    RAISE EXCEPTION 'sense restores are never deleted; retire them' USING ERRCODE = 'insufficient_privilege';",
        '    RETURN OLD;',
      ),
  ],
  [
    'F16 restores: restore function granted to PUBLIC',
    'res',
    (t) => t + '\nGRANT EXECUTE ON FUNCTION english.sense_restore_add(text, text, text, text, text) TO PUBLIC;\n',
  ],
  [
    'F17 restores: manifest disposition check removed',
    'res',
    (t) =>
      replaceOnce(
        t,
        "    IF disp <> 'RESTORE' THEN\n      RAISE EXCEPTION 'the review disposition for this pair is %, not RESTORE', disp USING ERRCODE = 'check_violation';\n    END IF;\n",
        '',
      ),
  ],
  [
    'F18 restores: manifest foreign key removed',
    'res',
    (t) =>
      replaceOnce(
        t,
        '  CONSTRAINT sense_restores_manifest FOREIGN KEY (review_version, lemma, synset)\n    REFERENCES english.review_manifest (version, lemma, synset),\n',
        '',
      ),
  ],
  [
    'F19 restores: retire-on-block trigger does nothing',
    'res',
    (t) =>
      replaceOnce(
        t,
        '           WHERE lemma = NEW.lemma AND retired_at IS NULL AND (NEW.synset IS NULL OR synset = NEW.synset)',
        '           WHERE false AND lemma = NEW.lemma',
      ),
  ],
  [
    'F20 restores: manifest checksum not verified',
    'res',
    (t) => replaceOnce(t, '  IF computed IS DISTINCT FROM p_sha256 THEN', '  IF false THEN'),
  ],
  [
    'F21 restores: manifest no longer frozen against updates',
    'res',
    (t) =>
      replaceOnce(
        t,
        "  IF TG_OP = 'INSERT' AND current_setting('aa.review_load', true) = txid_current()::text THEN",
        "  IF TG_OP = 'UPDATE' OR (TG_OP = 'INSERT' AND current_setting('aa.review_load', true) = txid_current()::text) THEN",
      ),
  ],
  [
    'F22 [R5 F-1] actor also accepted from the stored hash (hex) instead of the raw token',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        "  WHERE s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'))\n",
        "  WHERE (s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) OR encode(s.id_hash, 'hex') = p_token)\n",
      ),
  ],
  [
    'F23 [R5 F-1] reviewer list accepts the stored hash (hex)',
    'fwd',
    (t) =>
      replaceOnce(
        t,
        "  WHERE length(p_token) BETWEEN 32 AND 200 AND s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) AND s.revoked_at IS NULL",
        "  WHERE (s.id_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')) OR encode(s.id_hash, 'hex') = p_token) AND s.revoked_at IS NULL",
      ),
  ],
];

const dir = mkdtempSync(join(tmpdir(), 'e2fi-'));
const rows = [];
let survived = 0;
for (const [name, target, mutate] of cases) {
  const file = join(dir, `${name.slice(0, 3)}.sql`);
  writeFileSync(file, mutate(target === 'fwd' ? fwd : res));
  const env = { ...process.env, [target === 'fwd' ? 'E2_FORWARD_SQL' : 'E2_RESTORES_SQL']: file };
  const report = join(dir, `${name.slice(0, 3)}.json`);
  const r = spawnSync(
    'npx',
    ['vitest', 'run', '--config', 'vitest.e2proposal.config.mts', '--reporter=json', `--outputFile=${report}`],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 64 << 20 },
  );
  let failed = [];
  let ran = 0;
  try {
    const json = JSON.parse(readFileSync(report, 'utf8'));
    ran = json.numTotalTests;
    failed = json.testResults.flatMap((f) =>
      f.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.split(' ')[0]),
    );
  } catch {
    failed = [];
  }
  // Caught only when the suite actually ran and at least one named test failed. A suite that did not
  // run (for example SQL that does not apply) counts as NOT caught, so it cannot hide a survivor.
  const caught = r.status !== 0 && ran > 0 && failed.length > 0;
  if (!caught) survived += 1;
  rows.push(`${caught ? 'CAUGHT  ' : 'SURVIVED'} ${name}: ${failed.join(', ')}`);
  process.stdout.write(`${rows.at(-1)}\n`);
}
process.stdout.write(`\n${cases.length - survived}/${cases.length} weakened versions caught\n`);
process.exit(survived === 0 ? 0 : 1);
