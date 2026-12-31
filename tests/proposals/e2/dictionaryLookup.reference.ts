/**
 * PROPOSAL REFERENCE (not application code): how the E-1 server lookup combines its sources, so the
 * DG-SAFE-4 restore path can be tested end to end before E-1 exists. The E-1 implementation must follow
 * the same order and rules, in a `server-only` module:
 *   1. normalise and validate the word; DEFINE holds and invalid input give the constant not-found reply;
 *   2. read the active blocks and restores from the database (english.active_blocks, english.active_restores);
 *   3. a whole-word block wins over everything: constant not-found reply;
 *   4. senses = the static (child-facing) senses, minus any sense block;
 *   5. plus each restored pair for THIS word whose hidden definition is in the server-only quarantine and
 *      whose exact (word, sense) is not blocked; other words of the same WordNet group are untouched;
 *   6. approved AA Pro meanings (english.entries_for_children) come first;
 *   7. nothing found: the constant not-found reply (never echoing the word).
 * The quarantine is read only on the server. Nothing from it is returned unless step 5 allows it.
 */
import type postgres from 'postgres';

export type StaticSense = { id: string; d: string; x: string[]; syn: string[]; ant: string[] };
export type StaticData = Record<string, { p: string; f?: string[]; s: StaticSense[] }[]>;
export type Quarantine = Record<string, Record<string, { d: string; x: string[]; p: string }>>;
export type LookupResult =
  | { status: 'not_found'; message: string }
  | {
      status: 'found';
      word: string;
      reviewed: { part_of_speech: string; level: string; meaning: string; example: string | null }[];
      senses: { id: string; pos: string; definition: string; examples: string[]; restored: boolean }[];
    };

export const NOT_FOUND = Object.freeze({
  status: 'not_found',
  message: 'This word is not in the AA Pro dictionary.',
} as const);
const WORD = /^[a-z][a-z' -]{0,39}$/;
const POS: Record<string, string> = { n: 'noun', v: 'verb', a: 'adjective', s: 'adjective', r: 'adverb' };

export async function lookupWord(
  input: string,
  deps: {
    sql: postgres.Sql<Record<string, unknown>>;
    staticData: StaticData;
    quarantine: Quarantine;
    held: ReadonlySet<string>;
  },
): Promise<LookupResult> {
  const word = input.trim().toLowerCase();
  if (!WORD.test(word) || deps.held.has(word)) return NOT_FOUND;
  const blocks = await deps.sql<
    { lemma: string; synset: string | null }[]
  >`SELECT * FROM english.active_blocks() WHERE lemma = ${word}`;
  if (blocks.some((b) => b.synset === null)) return NOT_FOUND;
  const blockedSense = new Set(blocks.map((b) => b.synset));
  const senses: Extract<LookupResult, { status: 'found' }>['senses'] = [];
  for (const group of deps.staticData[word] ?? []) {
    for (const s of group.s) {
      if (!blockedSense.has(s.id))
        senses.push({ id: s.id, pos: group.p, definition: s.d, examples: s.x, restored: false });
    }
  }
  const restores = await deps.sql<
    { lemma: string; synset: string }[]
  >`SELECT * FROM english.active_restores() WHERE lemma = ${word}`;
  for (const r of restores) {
    const hidden = deps.quarantine[word]?.[r.synset];
    if (r.lemma !== word || !hidden || blockedSense.has(r.synset) || senses.some((s) => s.id === r.synset)) continue;
    senses.push({
      id: r.synset,
      pos: POS[r.synset.slice(-1)] ?? hidden.p,
      definition: hidden.d,
      examples: hidden.x,
      restored: true,
    });
  }
  const reviewed = await deps.sql<{ part_of_speech: string; level: string; meaning: string; example: string | null }[]>`
    SELECT part_of_speech, level, meaning, example FROM english.entries_for_children WHERE lemma = ${word} ORDER BY level`;
  if (!senses.length && !reviewed.length) return NOT_FOUND;
  return { status: 'found', word, reviewed: [...reviewed], senses };
}
