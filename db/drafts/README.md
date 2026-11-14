# db/drafts — candidate SQL under review (NOT migrations)

Nothing in this folder is applied by `scripts/db-migrate.mjs`, by any build, or by CI to a shared
database. The files are unnumbered candidates kept here so that reviewers can read them and so that
the database tests can install them into throw-away local databases. A file moves to `db/migrations`
(with a number) and `db/rollback` only after the Product Owner approves its exact text and checksum.

## RD-1 Concept Diagram, dual author (release candidate, 14 Nov 2026)

No migration number is assigned to any of these files. The sequence 0035 (TL-5), 0036 (TL-4,
conditional reservation) and 0037 (TU) is not on `main`; RD-1's number is a Product Owner decision
taken when that sequence is confirmed.

| File | Purpose | Install order |
|---|---|---|
| `rd1a_concept_diagrams.CANDIDATE_v8.sql` | Tables, functions and triggers for parent and teacher concept diagrams, per-student publications, and takedowns (reasoned, reversible, history kept) | after migrations 0001–0034 |
| `rd1a_concept_diagram_limits.CANDIDATE.sql` | D1 size limits (40 concepts, 40 links). Without it, published diagrams stay readable and authoring/publishing is refused | any time (independent) |
| `rd1_book_revisions.CANDIDATE.sql` | Per-book revision counter for stale-form protection on the parent's book page. **The application refuses protected book changes without it (Q1), so it must be installed before, or together with, the application code** | any time (needs `books`) |
| `rd1_admin_content_oversight.CANDIDATE.sql` | Lets the Admin permission "Concept diagram oversight" be stored (widens the CHECK of migration 0006). Grants nothing. Without it only the Super Admin has oversight | any time (needs `admin_permissions`) |
| `rd1a_concept_diagrams_rollback.CANDIDATE_v8.sql` | Removes the diagram schema (and the D1 function). **Refuses, changing nothing, if any diagram, series, publication or takedown row exists** | — |
| `rd1a_concept_diagram_limits_rollback.CANDIDATE.sql` | Removes only the D1 limits function | — |
| `rd1_book_revisions_rollback.CANDIDATE.sql` | Removes the revision counter (no user content). Protected book changes are then refused until it is installed again | — |
| `rd1_admin_content_oversight_rollback.CANDIDATE.sql` | Restores the permission list of migration 0006. Fails, changing nothing, while any Admin holds the permission | — |

The four installs are order-independent (same resulting schema in any order; rehearsed on fresh
and filled local databases, and in both arrival orders with the TL-4 draft). The application treats
the diagram schema as present only when it matches `src/server/conceptDiagramSchemaExpected.ts`
exactly; regenerate that file with `scripts/rd1-schema-fingerprint.mjs --ts` after any reviewed
change to the v8 file.
