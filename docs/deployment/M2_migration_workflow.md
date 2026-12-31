# M2 — Protected migration workflow (`.github/workflows/migrate-test-db.yml`)

**Status: INACTIVE.** Implementation preparation only (PO-26; post-apply ANALYZE added under PO-37 Option A,
approved 30 Dec 2026). This document describes the workflow. It does not authorise running it.

## What is not done, and needs separate approval

- Creating the dedicated migration credential (secret `MIGRATION_DATABASE_URL`).
- Creating the protected environment `aa-pro-test-migrations` (PO as required reviewer, self-review prevented,
  `main` only).
- Setting the repository variable `AA_M2_MIGRATE_ENABLED`.
- Merging this workflow to `main`.
- Removing the migration step from the Vercel build, or the owner credential from Vercel.
- Any run against TEST or production.

## The four locks that keep it inactive

1. It can only be started by hand (`workflow_dispatch`), and only once the file is on `main`.
2. Both jobs require `vars.AA_M2_MIGRATE_ENABLED == 'true'`, which is not set.
3. The apply job uses the protected environment, which does not exist yet.
4. The secret does not exist.

## Steps when it is eventually approved and run

| Job | Step | Fails the run when | Writes to the database |
|---|---|---|---|
| plan | Refuse unless `main` and the approved commit | The ref is not `main`, or the SHA is not the approved one | No |
| plan | List the files and checksums; refuse unless the approved manifest | The manifest SHA-256 differs | No (no connection) |
| plan | Credential guard (`check-migration-credential.mjs`) | The secret is named anywhere else | No |
| apply (PO review) | Refuse unless `main` and the approved commit (again) | As above | No |
| apply | Read-only plan | An applied file is changed or missing, or the manifest differs | No (READ ONLY transaction) |
| apply | Apply | A migration fails: everything rolls back (one transaction, advisory lock) | Yes |
| apply | Read-only plan after apply | Anything is still pending | No |
| apply | **Refresh planner statistics (ANALYZE)** (PO-37 A) | Pending migrations, a changed file, the wrong manifest, or ANALYZE itself fails | Statistics only |

Every `| tee` step runs in `bash` with `pipefail`, so a failed command is never hidden.

## Post-apply ANALYZE (PO-37 Option A)

**Why.** Planner statistics can be stale straight after a migration or a bulk data change. In CI, stale
statistics made one statement run for 15–25 s (FL-1, 30 Dec 2026).

**How it behaves**

| Requirement (PO-37) | How the workflow meets it |
|---|---|
| Runs only after a successful apply | It is the last step, with the default `success()` condition: it runs only if every earlier step succeeded. Its script (`scripts/db-analyze.mjs`) also re-runs the read-only plan and refuses if anything is pending |
| A migration failure never counts as a successful ANALYZE | A failed apply skips the step and fails the job. A partial state is refused by the script (MA-02) |
| Status and logs captured | One JSON line in the job log and `analyze-after.json`: status, start time, statistics state before and after (tables; tables never analysed; rows changed since analyse), duration. No connection string is printed (MA-05) |
| Ordering and checksums unchanged | It runs after the apply. It never writes `schema_migrations`: same names, same checksums (MA-04) |
| Serial execution and manual approval kept | The same job, the same `concurrency` group (never cancelled) and the same environment review |
| Workflow stays inactive | Unchanged: the four locks above |

**Failure handling and reruns**

| Situation | Effect | What to do |
|---|---|---|
| Apply fails | Rolled back; ANALYZE skipped; job failed | Fix the cause. A new run needs a new approval (SHA and manifest) |
| ANALYZE refuses (pending, changed file, manifest) | Job failed; nothing analysed | Investigate. This means the apply did not complete as approved |
| ANALYZE fails after a successful apply (for example a timeout) | Migrations stay committed and are not undone or reordered; job failed | Use "Re-run failed jobs". The apply is then a no-op and ANALYZE runs again. ANALYZE is safe to repeat |
| Run cancelled during ANALYZE | Migrations committed; statistics partly refreshed (harmless) | Re-run as above. Autovacuum also refreshes statistics in time |

## Tests

| Test | What it covers |
|---|---|
| `tests/unit/m2CredentialGuard.test.ts` MG-01..10 | Secret only in the protected job; locks; ANALYZE is the last step, after apply and after the plan, never `always()`; pipefail on every `tee` step |
| `tests/db/m2MigratePlan.test.ts` MP-01..08 | Manifest; read-only plan; refusals; flags |
| `tests/db/m2Analyze.test.ts` MA-01..05 | Analyses an up-to-date database; refuses pending, changed or unapproved states; never writes `schema_migrations`; repeatable; no secret in the output |
