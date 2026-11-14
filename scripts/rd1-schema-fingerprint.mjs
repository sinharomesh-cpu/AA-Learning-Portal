// RD-1 (NEW LOCAL IMPLEMENTATION): prints the expected-schema table for
// src/server/conceptDiagramSchemaExpected.ts from a DISPOSABLE local database that has the
// migrations plus the reviewed SQL candidate applied. Never point it at a shared database.
// Usage: DATABASE_URL=postgres://.../throwaway node scripts/rd1-schema-fingerprint.mjs          (JSON)
//        DATABASE_URL=... node scripts/rd1-schema-fingerprint.mjs --ts > src/server/conceptDiagramSchemaExpected.ts
import postgres from 'postgres';

const TABLES = [
  'chapter_concept_diagrams',
  'concept_diagram_series',
  'concept_nodes',
  'concept_links',
  'concept_diagram_publications',
  'concept_diagram_takedowns',
];
const FUNCTIONS = [
  'concept_diagram_series_before_write()',
  'concept_diagram_teacher_scope(uuid, uuid)',
  'concept_diagram_author_lock(uuid, text, uuid, uuid)',
  'chapter_concept_diagrams_before_write()',
  'concept_diagram_problem(uuid)',
  'chapter_concept_diagrams_after_release()',
  'concept_parts_before_write()',
  'concept_diagram_publications_before_write()',
  'concept_diagram_publications_superseded()',
  'concept_diagram_publish_to_students(uuid, uuid, uuid[])',
  'concept_diagram_new_draft(uuid, uuid)',
  'book_chapters_keep_teacher_diagrams()',
  'concept_diagram_oversight_actor(uuid)',
  'concept_diagram_takedowns_before_write()',
];
const TRIGGERS = [
  'concept_diagram_series.concept_diagram_series_before_write',
  'chapter_concept_diagrams.chapter_concept_diagrams_before_write',
  'chapter_concept_diagrams.chapter_concept_diagrams_after_release',
  'concept_nodes.concept_nodes_before_write',
  'concept_links.concept_links_before_write',
  'concept_diagram_publications.concept_diagram_publications_before_write',
  'concept_diagram_publications.concept_diagram_publications_superseded',
  'book_chapters.book_chapters_keep_teacher_diagrams',
  'concept_diagram_takedowns.concept_diagram_takedowns_before_write',
];

const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
try {
  const tables = await sql`
    SELECT c.relname AS name, md5(
      coalesce((SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text
                                  || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attname)
                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '') || '|' ||
      coalesce((SELECT string_agg(k.conname || '=' || pg_get_constraintdef(k.oid), ',' ORDER BY k.conname)
                FROM pg_constraint k WHERE k.conrelid = c.oid), '') || '|' ||
      coalesce((SELECT string_agg(x.def, ',' ORDER BY x.def COLLATE "C")
                FROM (SELECT regexp_replace(pg_get_indexdef(i.indexrelid), ' ON [a-z_.]+ ', ' ON t ') AS def
                      FROM pg_index i WHERE i.indrelid = c.oid) x), '')) AS fp
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind = 'r' AND c.relname = ANY(${TABLES}::text[]) ORDER BY 1`;
  const functions = await sql`
    SELECT f AS sig, md5(p.prosrc) || ':' || l.lanname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') AS fp
    FROM unnest(${FUNCTIONS}::text[]) AS f JOIN pg_proc p ON p.oid = to_regprocedure('public.' || f)
    JOIN pg_language l ON l.oid = p.prolang`;
  const triggers = await sql`
    SELECT c.relname || '.' || t.tgname AS key,
           pn.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || t.tgtype::int AS fp
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE NOT t.tgisinternal AND c.relname || '.' || t.tgname = ANY(${TRIGGERS}::text[]) ORDER BY 1`;
  if (tables.length !== TABLES.length || functions.length !== FUNCTIONS.length || triggers.length !== TRIGGERS.length) {
    throw new Error('The database does not have the complete candidate schema.');
  }
  const obj = (rows, k) => Object.fromEntries(rows.map((r) => [r[k], r.fp]));
  const out = { tables: obj(tables, 'name'), functions: obj(functions, 'sig'), triggers: obj(triggers, 'key') };
  if (process.argv.includes('--ts')) {
    // The whole generated file. The table fingerprints are bare MD5 values, which the repository's
    // secret scan would report as high-entropy strings, so each carries the usual allowlist pragma.
    const q = (v) => `'${String(v).replace(/'/g, "\\'")}'`;
    const block = (o, pragma) =>
      Object.entries(o)
        .map(
          ([k, v]) =>
            `    ${/^[a-z_]+$/.test(k) ? k : q(k)}: ${q(v)},${pragma ? ' // pragma: allowlist secret (public schema fingerprint)' : ''}`,
        )
        .join('\n');
    console.log(`import 'server-only';

/**
 * Generated by scripts/rd1-schema-fingerprint.mjs --ts from a disposable database with the migrations
 * and rd1a_concept_diagrams.CANDIDATE_v8.sql (SHA-256 in the RD-1 evidence pack). Regenerate after any
 * reviewed change to that SQL; tests/db/rd1ConceptDiagrams.test.ts fails while this is out of date.
 * These are fingerprints of the public schema definition, not secrets.
 */
// prettier-ignore
export const EXPECTED_SCHEMA = {
  tables: {
${block(out.tables, true)}
  },
  functions: {
${block(out.functions, false)}
  },
  triggers: {
${block(out.triggers, false)}
  },
} as const;`);
  } else {
    console.log(JSON.stringify(out, null, 2));
  }
} finally {
  await sql.end();
}
