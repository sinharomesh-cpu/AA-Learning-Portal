import 'server-only';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

/**
 * E-1 Dictionary look-up (CR-11 FR-034, IA-1 as amended by PO-05: one page, word in the POST body only).
 *
 * Order (DG-SAFE): validate input → guard list (held and blocked words, server-only) → child-safe static data
 * (DG-SAFE build: blocked words, hidden senses and held words are already absent) → constant NOT_FOUND.
 * Approved AA Pro meanings and Super Admin restores (E-2) are not part of E-1 and are never read here.
 *
 * Privacy (PO-05): the looked-up word is never logged, stored, cached or sent anywhere. This module logs only
 * fixed codes, never an error message (which could contain the input). Results never echo the input for
 * anything that is not found.
 */

export interface Sense {
  definition: string;
  examples: string[];
  synonyms: string[];
  antonyms: string[];
}
export interface WordClass {
  partOfSpeech: string;
  /** Child-friendly name of the word class. */
  label: string;
  senses: Sense[];
}
export interface Entry {
  word: string;
  /** At most three senses, shown first. */
  main: WordClass[];
  /** The rest, under "More meanings". */
  more: WordClass[];
}
export type LookupResult = { status: 'found'; entry: Entry } | { status: 'not_found' } | { status: 'error' };

/** The single not-found result for blocked, held, unknown and invalid input (SAFE-T01). */
export const NOT_FOUND: LookupResult = Object.freeze({ status: 'not_found' }) as LookupResult;
export const NOT_FOUND_TEXT = 'This word is not in the AA Pro dictionary.';
export const MAX_LENGTH = 40;
export const MAIN_SENSES = 3;

const LABELS: Record<string, string> = {
  noun: 'a naming word (noun)',
  verb: 'a doing word (verb)',
  adjective: 'a describing word (adjective)',
  adverb: 'a word that tells how (adverb)',
};

// ------------------------------------------------------------------ data (DG-SAFE static data format)
interface RawSense {
  id: string;
  d: string;
  x: string[];
  syn: string[];
  ant: string[];
}
interface RawPos {
  p: string;
  f: string[];
  s: RawSense[];
}
export interface DictionaryData {
  entries: Record<string, RawPos[]>;
  /** Lower-cased word → lemma as stored (proper nouns keep their capitals); a lower-case lemma wins. */
  lower: Map<string, string>;
  /** Inflected form (lower-cased) → lemma (lower-cased), from the WordNet forms of each entry. */
  forms: Map<string, string>;
  /** Held and blocked words (server-only): never found, and never reached through a word form. */
  guard: Set<string>;
}

function readJson(path: string): unknown {
  const buf = readFileSync(path);
  return JSON.parse((path.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8'));
}

/** Loads `static_data.json(.gz)` and `guard_words.json` from a server-only directory. */
export function loadDictionaryData(dir: string): DictionaryData {
  // The directory comes from configuration; it is not traced into the build (no whole-project tracing).
  const base = resolve(/* turbopackIgnore: true */ process.cwd(), dir);
  const file = ['static_data.json.gz', 'static_data.json'].map((f) => join(/* turbopackIgnore: true */ base, f));
  let entries: Record<string, RawPos[]> | undefined;
  for (const f of file) {
    try {
      entries = readJson(f) as Record<string, RawPos[]>;
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== 'ENOENT') throw e;
    }
  }
  if (!entries) throw new Error('dictionary data missing');
  const guardRaw = readJson(join(/* turbopackIgnore: true */ base, 'guard_words.json'));
  if (!Array.isArray(guardRaw) || !guardRaw.every((w) => typeof w === 'string')) throw new Error('guard list invalid');
  const guard = new Set(guardRaw.map((w) => w.toLowerCase()));
  const forms = new Map<string, string>();
  const lower = new Map<string, string>();
  for (const lemma of Object.keys(entries)) {
    const k = lemma.toLowerCase();
    if (guard.has(k))
      delete entries[lemma]; // defence in depth: the build never ships them
    else if (!lower.has(k) || lemma === k) lower.set(k, lemma);
  }
  for (const [lemma, groups] of Object.entries(entries))
    for (const g of groups)
      for (const f of g.f) {
        const k = f.toLowerCase();
        if (!forms.has(k) && !lower.has(k)) forms.set(k, lemma.toLowerCase());
      }
  return { entries, lower, forms, guard };
}

// ------------------------------------------------------------------ input
/** Lower-cased, trimmed, single-spaced word, or null when the input is not a word we accept. */
export function normaliseWord(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > MAX_LENGTH * 4) return null;
  const w = input.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[’‘]/g, "'");
  if (w.length < 1 || w.length > MAX_LENGTH) return null;
  if (!/^[a-z](?:[a-z' -]*[a-z])?$/.test(w)) return null;
  return w;
}

/** Candidate base forms, in order: the word itself, a WordNet form, then regular English endings. */
function candidates(w: string, data: DictionaryData): string[] {
  const out = [w];
  const f = data.forms.get(w);
  if (f) out.push(f);
  const add = (c: string) => c.length > 1 && out.push(c);
  if (w.endsWith('ies')) add(w.slice(0, -3) + 'y');
  if (w.endsWith('es')) add(w.slice(0, -2));
  if (w.endsWith('s') && !w.endsWith('ss')) add(w.slice(0, -1));
  for (const suf of ['ing', 'ed']) {
    if (!w.endsWith(suf)) continue;
    const stem = w.slice(0, -suf.length);
    add(stem);
    add(stem + 'e');
    if (stem.length > 2 && stem.at(-1) === stem.at(-2)) add(stem.slice(0, -1));
    if (suf === 'ed' && stem.endsWith('i')) add(stem.slice(0, -1) + 'y');
  }
  return out;
}

function render(word: string, groups: RawPos[]): Entry {
  const main: WordClass[] = [];
  const more: WordClass[] = [];
  let shown = 0;
  for (const g of groups) {
    const senses = g.s.map((s) => ({ definition: s.d, examples: s.x, synonyms: s.syn, antonyms: s.ant }));
    const take = Math.max(0, Math.min(senses.length, MAIN_SENSES - shown));
    const label = LABELS[g.p] ?? g.p;
    if (take) main.push({ partOfSpeech: g.p, label, senses: senses.slice(0, take) });
    if (senses.length > take) more.push({ partOfSpeech: g.p, label, senses: senses.slice(take) });
    shown += take;
  }
  return { word, main, more };
}

/** Pure look-up against loaded data. */
export function lookupIn(data: DictionaryData, input: unknown): LookupResult {
  const w = normaliseWord(input);
  if (!w) return NOT_FOUND;
  const cs = candidates(w, data);
  // SAFE-T05: if the input, or any base form it could come from, is held or blocked, it is not found, even
  // when WordNet lists the inflected form as a word of its own (for example a past-tense adjective).
  if (cs.some((c) => data.guard.has(c))) return NOT_FOUND;
  for (const c of cs) {
    const lemma = data.lower.get(c);
    if (lemma) return { status: 'found', entry: render(lemma, data.entries[lemma]!) };
  }
  return NOT_FOUND;
}

// ------------------------------------------------------------------ configuration and the server entry point
/**
 * The Dictionary is off unless AA_DICTIONARY_ENABLED is "true" and AA_DICTIONARY_DATA names the server-only
 * data directory. Child activation is BLOCKED (DG-SAFE release gate): no deployment sets these yet.
 */
export function dictionaryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AA_DICTIONARY_ENABLED === 'true' && !!env.AA_DICTIONARY_DATA;
}

let cached: { dir: string; data: DictionaryData } | null = null;
export type Logger = (code: string) => void;
// Fixed codes only. Never pass an error object or message: it can contain the looked-up word.
const defaultLogger: Logger = (code) => console.error(`[dictionary] ${code}`);

export function lookupWord(input: unknown, opts: { env?: NodeJS.ProcessEnv; log?: Logger } = {}): LookupResult {
  const env = opts.env ?? process.env;
  const log = opts.log ?? defaultLogger;
  try {
    if (!dictionaryEnabled(env)) return NOT_FOUND;
    const dir = env.AA_DICTIONARY_DATA!;
    if (!cached || cached.dir !== dir) cached = { dir, data: loadDictionaryData(dir) };
    return lookupIn(cached.data, input);
  } catch {
    log('lookup_failed');
    return { status: 'error' };
  }
}

/** Test-only: forget the loaded data. */
export function resetDictionaryCache() {
  cached = null;
}
