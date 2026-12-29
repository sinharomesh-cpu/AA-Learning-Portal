/**
 * "Recently looked up" (DG-1, PO-05): this browser tab only (sessionStorage). At most 10 found words; never
 * blocked, unknown or invalid input; never sent to the server; cleared when the tab closes, at sign-out and
 * by the Clear button.
 */
export const RECENTS_KEY = 'aa-pro:dictionary-recent';
export const RECENTS_MAX = 10;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
/** For useSyncExternalStore: re-render when the list changes in this tab. */
export function subscribeRecents(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
/** Snapshot as the stored string (stable while unchanged). */
export function recentsSnapshot(): string {
  try {
    return store()?.getItem(RECENTS_KEY) ?? '[]';
  } catch {
    return '[]';
  }
}
export function parseRecents(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string').slice(0, RECENTS_MAX) : [];
  } catch {
    return [];
  }
}

function store(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function readRecents(): string[] {
  return parseRecents(recentsSnapshot());
}

/** Adds a found word (the lemma from the server's result, not the typed text) to the front. */
export function addRecent(word: string): string[] {
  const next = [word, ...readRecents().filter((w) => w !== word)].slice(0, RECENTS_MAX);
  try {
    store()?.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the list is a convenience only.
  }
  notify();
  return next;
}

export function clearRecents(): void {
  try {
    store()?.removeItem(RECENTS_KEY);
  } catch {
    // Unavailable storage holds nothing to clear.
  }
  notify();
}
