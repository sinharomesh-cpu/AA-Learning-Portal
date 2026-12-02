import 'server-only';
import type { Db } from './db/client';
import { EXPECTED_SCHEMA } from './conceptDiagramSchemaExpected';

/**
 * RD-1 schema readiness (D1-R1, D1-R2; NEW LOCAL IMPLEMENTATION, 13 Nov 2026). Fail-closed.
 *
 * The concept-diagram schema is "ready" only if EVERY object the parent and teacher paths execute
 * matches the reviewed SQL candidate exactly:
 *  - each table: its columns (name, type, nullability, default), its constraints and its indexes,
 *    compared as one fingerprint per table;
 *  - each function: present with its argument types, and the MD5 of its body (pg_proc.prosrc), its
 *    language and its security setting;
 *  - each trigger: on the expected table, calling the expected function in schema public, with the
 *    expected timing, level and events (tgtype), and firing in ordinary sessions: tgenabled 'O' or
 *    'A'. 'D' (disabled) and 'R' (replica only) are NOT ready.
 * There is one accepted generation (the local dual-author candidate). A partly installed, altered
 * or older schema matches nothing and is "not ready". The D1 limits function is configuration and
 * is checked separately (conceptDiagramLimits). The expected values are generated from the
 * candidate SQL by scripts/rd1-schema-fingerprint.mjs and checked by tests/db/rd1ConceptDiagrams.test.ts.
 */
export interface ObservedSchema {
  tables: Record<string, string>;
  functions: Record<string, string>;
  triggers: Record<string, string>;
}

export async function observeSchema(sql: Db): Promise<ObservedSchema> {
  const tables = await sql<Array<{ name: string; fp: string }>>`
    SELECT c.relname AS name, md5(
      coalesce((SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text
                                  || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' ORDER BY a.attname)
                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '') || '|' ||
      coalesce((SELECT string_agg(k.conname || '=' || pg_get_constraintdef(k.oid), ',' ORDER BY k.conname)
                FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype <> 'n'), '') || '|' ||
      coalesce((SELECT string_agg(x.def, ',' ORDER BY x.def COLLATE "C")
                FROM (SELECT regexp_replace(pg_get_indexdef(i.indexrelid), ' ON [a-z_.]+ ', ' ON t ') AS def
                      FROM pg_index i WHERE i.indrelid = c.oid) x), '')) AS fp
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind = 'r' AND c.relname = ANY(${Object.keys(EXPECTED_SCHEMA.tables)}::text[])`;
  const functions = await sql<Array<{ sig: string; fp: string }>>`
    SELECT f AS sig, md5(p.prosrc) || ':' || l.lanname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') AS fp
    FROM unnest(${Object.keys(EXPECTED_SCHEMA.functions)}::text[]) AS f
    JOIN pg_proc p ON p.oid = to_regprocedure('public.' || f)
    JOIN pg_language l ON l.oid = p.prolang`;
  const triggers = await sql<Array<{ key: string; fp: string }>>`
    SELECT c.relname || '.' || t.tgname AS key,
           pn.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || '):' || t.tgtype::int AS fp,
           t.tgenabled::text AS enabled
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')`;
  return {
    tables: Object.fromEntries(tables.map((r) => [r.name, r.fp])),
    functions: Object.fromEntries(functions.map((r) => [r.sig, r.fp])),
    triggers: Object.fromEntries(triggers.map((r) => [r.key, r.fp])),
  };
}

/** Every difference from the reviewed candidate (empty = ready). For diagnostics and tests. */
export function schemaDifferences(o: ObservedSchema): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(EXPECTED_SCHEMA.tables)) if (o.tables[k] !== v) out.push(`table ${k}`);
  for (const [k, v] of Object.entries(EXPECTED_SCHEMA.functions)) if (o.functions[k] !== v) out.push(`function ${k}`);
  for (const [k, v] of Object.entries(EXPECTED_SCHEMA.triggers)) if (o.triggers[k] !== v) out.push(`trigger ${k}`);
  return out;
}

/** True only when the whole dual-author schema matches the reviewed candidate exactly. */
export async function conceptDiagramSchemaMatches(sql: Db): Promise<boolean> {
  return schemaDifferences(await observeSchema(sql)).length === 0;
}
