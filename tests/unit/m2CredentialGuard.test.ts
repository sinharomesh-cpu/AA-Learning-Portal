import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkMigrationCredential, workflowJobs } from '../../scripts/check-migration-credential.mjs';

/**
 * M2 guard (PO-26, preparation; the workflow is not active). MG-01..08: the migration credential may appear
 * only as a secret in the protected job of .github/workflows/migrate-test-db.yml; the Vercel build cut-over (G3)
 * is PENDING until the PO approves it. Synthetic file contents only; nothing connects anywhere.
 */
type Result = { problems: string[]; pending: string[] };
const run = (files: Record<string, string>, requireCutover = false): Result =>
  checkMigrationCredential({
    files: Object.keys(files),
    read: (f: string) => {
      if (!(f in files)) throw new Error('missing');
      return files[f]!;
    },
    requireCutover,
  });
const WF = '.github/workflows/migrate-test-db.yml';
const secret = '${{ secrets.MIGRATION_DATABASE_URL }}';
const workflow = (applyEnv = '    environment: aa-pro-test-migrations\n', ref = secret) =>
  `name: x\non: workflow_dispatch\njobs:\n  plan:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo plan\n` +
  `  apply:\n    needs: plan\n${applyEnv}    steps:\n      - env:\n          DATABASE_URL: ${ref}\n        run: node scripts/db-migrate.mjs\n`;
const builds = {
  migrating: "import { applyMigrationsIfAllowed } from './migration-gate.mjs';\n",
  cutOver: "spawnSync('npx', ['next', 'build']);\n",
};

describe('M2 migration-credential guard', () => {
  it('MG-01 the credential as a secret in the protected job passes', () => {
    expect(run({ [WF]: workflow(), 'scripts/vercel-build.mjs': builds.cutOver })).toEqual({
      problems: [],
      pending: [],
    });
  });

  it('MG-02 a job without the protected environment is refused (G1)', () => {
    const r = run({ [WF]: workflow(''), 'scripts/vercel-build.mjs': builds.cutOver });
    expect(r.problems).toEqual([expect.stringMatching(/^G1 .*job "apply".*without environment/)]);
  });

  it('MG-03 a different environment name is refused (G1)', () => {
    const r = run({ [WF]: workflow('    environment: production\n'), 'scripts/vercel-build.mjs': builds.cutOver });
    expect(r.problems).toHaveLength(1);
  });

  it('MG-04 anything other than a secret reference is refused (G1)', () => {
    const r = run({ [WF]: workflow(undefined, '${{ vars.MIGRATION_DATABASE_URL }}'), 'scripts/vercel-build.mjs': '' });
    expect(r.problems).toEqual([expect.stringMatching(/other than as a secret/)]);
  });

  it('MG-05 any other file naming the credential is refused (G2): app code, build script, other workflows', () => {
    for (const f of ['src/server/db.ts', 'scripts/vercel-build.mjs', '.github/workflows/ci.yml', 'vercel.json']) {
      const r = run({ [f]: 'process.env.MIGRATION_DATABASE_URL', [WF]: workflow() });
      expect(r.problems, f).toContain(`G2 ${f}: names MIGRATION_DATABASE_URL`);
    }
  });

  it('MG-06 the Vercel build still migrating is PENDING, and a failure with --require-cutover (G3)', () => {
    expect(run({ 'scripts/vercel-build.mjs': builds.migrating })).toEqual({
      problems: [],
      pending: ['G3 scripts/vercel-build.mjs still applies migrations'],
    });
    expect(run({ 'scripts/vercel-build.mjs': builds.migrating }, true).problems).toHaveLength(1);
  });

  it('MG-07 jobs are split correctly (a later job cannot borrow an earlier job environment)', () => {
    const text = workflow();
    expect(Object.keys(workflowJobs(text))).toEqual(['plan', 'apply']);
    const swapped =
      `jobs:\n  apply:\n    environment: aa-pro-test-migrations\n    steps: []\n` +
      `  sneak:\n    steps:\n      - env:\n          X: ${secret}\n`;
    expect(run({ [WF]: swapped, 'scripts/vercel-build.mjs': '' }).problems).toEqual([
      expect.stringMatching(/job "sneak"/),
    ]);
  });

  it('MG-08 the real repository passes today (G3 pending), and the real workflow is locked off', () => {
    const out = execFileSync('node', ['scripts/check-migration-credential.mjs'], { encoding: 'utf8' });
    expect(out).toContain('PENDING');
    expect(out).toContain('confined to the protected job');
    const wf = readFileSync(WF, 'utf8');
    // Not active: manual start only, both jobs behind the unset repository variable, apply behind the environment.
    expect(wf).toMatch(/^on:\n {2}workflow_dispatch:/m);
    expect(wf).not.toMatch(/^ {2}(push|pull_request|schedule|workflow_run):/m);
    const jobs = workflowJobs(wf);
    expect(Object.keys(jobs)).toEqual(['plan', 'apply']);
    for (const j of Object.values(jobs)) expect(j).toContain("if: vars.AA_M2_MIGRATE_ENABLED == 'true'");
    expect(jobs.apply!).toMatch(/^ {4}environment: aa-pro-test-migrations$/m);
    expect(wf).toContain('concurrency:');
    expect(wf).toMatch(/cancel-in-progress: false/);
    // Workflow inputs reach shell steps only through env, never interpolated into a run script.
    for (const line of wf.split('\n').filter((l) => /^\s+run:/.test(l) || /^\s{10}\S/.test(l))) {
      expect(line).not.toMatch(/run:.*\$\{\{/);
    }
  });
  it('MG-09 PO-37 A: ANALYZE is the last apply step, after apply and the plan after apply, never always()', () => {
    const jobs = workflowJobs(readFileSync(WF, 'utf8'));
    const apply = jobs.apply!;
    const names = [...apply.matchAll(/^ {6}- (?:name: (.*)|uses: (\S+)|run: (.*))$/gm)].map(
      (m) => m[1] ?? m[2] ?? m[3],
    );
    const last = names.at(-1)!;
    expect(last).toMatch(/ANALYZE/);
    const iApply = names.findIndex((n) => /^Apply/.test(n!));
    const iAfter = names.findIndex((n) => /plan after apply/.test(n!));
    expect(iApply).toBeGreaterThan(-1);
    expect(iAfter).toBeGreaterThan(iApply);
    expect(names.length - 1).toBeGreaterThan(iAfter);
    const step = apply.slice(apply.indexOf('- name: Refresh planner statistics'));
    expect(step).not.toMatch(/if:\s*(always|failure|cancelled)\(\)/);
    expect(step).toContain('node scripts/db-analyze.mjs --expect-manifest-sha "$EXPECTED_MANIFEST_SHA"');
    // The plan job never gets the credential or the ANALYZE step.
    expect(jobs.plan).not.toContain('db-analyze');
  });

  it('MG-10 every step that pipes into tee runs in bash with pipefail, so a failure is never hidden', () => {
    const wf = readFileSync(WF, 'utf8');
    const steps = wf.split(/\n(?= {6}- )/);
    for (const st of steps.filter((x) => /\|\s*tee /.test(x)))
      expect(st, st.slice(0, 80)).toMatch(/^ {8}shell: bash$/m);
  });
});
