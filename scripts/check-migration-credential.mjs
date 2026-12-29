#!/usr/bin/env node
/**
 * M2 guard (PO-26, implementation preparation; the protected migration workflow is NOT active).
 * Fails when the migration credential could reach anything other than the protected migration job:
 *  G1  MIGRATION_DATABASE_URL appears in .github/workflows/migrate-test-db.yml only inside a job whose
 *      `environment:` is aa-pro-test-migrations, and only as a secret reference.
 *  G2  No other tracked file names it (src/, scripts/, next.config.*, vercel.json, other workflows...), apart
 *      from this guard and its tests.
 *  G3  The Vercel build no longer migrates (scripts/vercel-build.mjs does not use the migration gate).
 *      Until the PO approves the cut-over, G3 is reported as PENDING; `--require-cutover` makes it a failure.
 * Reads files only; never connects to anything and never prints a secret value (there is none in the repo).
 * Usage: node scripts/check-migration-credential.mjs [--require-cutover]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const NAME = 'MIGRATION_DATABASE_URL';
export const WORKFLOW = '.github/workflows/migrate-test-db.yml';
export const ENVIRONMENT = 'aa-pro-test-migrations';
const ALLOWED_ELSEWHERE = new Set(['scripts/check-migration-credential.mjs', 'tests/unit/m2CredentialGuard.test.ts']);

/**
 * Splits a workflow into its jobs (top-level keys under `jobs:`), keyed by job id.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function workflowJobs(text) {
  const at = text.search(/^jobs:\s*$/m);
  if (at < 0) return {};
  const body = text.slice(at).split('\n').slice(1);
  /** @type {Record<string, string>} */
  const jobs = {};
  let current = null;
  for (const line of body) {
    const m = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(line);
    if (m) {
      current = m[1];
      jobs[current] = '';
    } else if (/^\S/.test(line)) break;
    else if (current) jobs[current] += `${line}\n`;
  }
  return jobs;
}

/**
 * @param {{ files: string[], read: (file: string) => string, requireCutover?: boolean }} input
 * @returns {{ problems: string[], pending: string[] }}
 */
export function checkMigrationCredential({ files, read, requireCutover = false }) {
  const problems = [];
  const pending = [];
  for (const f of files) {
    if (ALLOWED_ELSEWHERE.has(f)) continue;
    let text;
    try {
      text = read(f);
    } catch {
      continue; // unreadable (binary, removed): cannot name the credential in a way the build would use
    }
    if (!text.includes(NAME)) continue;
    if (f !== WORKFLOW) {
      problems.push(`G2 ${f}: names ${NAME}`);
      continue;
    }
    for (const [job, jt] of Object.entries(workflowJobs(text))) {
      if (!jt.includes(NAME)) continue;
      if (!new RegExp(`^ {4}environment:\\s*${ENVIRONMENT}\\s*(#.*)?$`, 'm').test(jt)) {
        problems.push(`G1 ${f}: job "${job}" uses ${NAME} without environment ${ENVIRONMENT}`);
      }
      const uses = jt.match(new RegExp(`[^\\n]*${NAME}[^\\n]*`, 'g')) ?? [];
      for (const u of uses) {
        if (!new RegExp(`\\$\\{\\{\\s*secrets\\.${NAME}\\s*\\}\\}`).test(u)) {
          problems.push(`G1 ${f}: job "${job}" refers to ${NAME} other than as a secret`);
        }
      }
    }
  }
  let build = '';
  try {
    build = read('scripts/vercel-build.mjs');
  } catch {
    build = '';
  }
  if (/migration-gate|db-migrate/.test(build)) {
    (requireCutover ? problems : pending).push('G3 scripts/vercel-build.mjs still applies migrations');
  }
  return { problems, pending };
}

function main() {
  const root = process.cwd();
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', cwd: root }).split('\0').filter(Boolean);
  const textFile = /\.(m?[jt]sx?|cjs|ya?ml|json|sh|env|example|toml)$/;
  const { problems, pending } = checkMigrationCredential({
    files: files.filter((f) => textFile.test(f) || path.basename(f).startsWith('.env')),
    read: (f) => readFileSync(path.join(root, f), 'utf8'),
    requireCutover: process.argv.includes('--require-cutover'),
  });
  for (const p of pending) console.log(`PENDING (cut-over needs separate PO approval): ${p}`);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`M2 guard: ${NAME} is confined to the protected job.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
