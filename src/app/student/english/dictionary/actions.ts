'use server';

import { getViewer } from '@/server/session';
import { type LookupResult, NOT_FOUND, lookupWord } from '@/server/dictionary/lookup';

/**
 * E-1 Dictionary look-up (PO-05): a Server Action, so the word travels only in the POST body to
 * /student/english/dictionary — never in a URL path or query. Students only, checked here on the server.
 * Nothing is logged, stored or sent to a third party; the result never contains a word that was not found.
 */
export type DictionaryState = { result: LookupResult | null };

export async function lookupWordAction(_prev: DictionaryState, form: FormData): Promise<DictionaryState> {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== 'student' || viewer.mfaPending) return { result: NOT_FOUND };
  return { result: lookupWord(form.get('word')) };
}
