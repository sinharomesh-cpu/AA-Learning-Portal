'use client';

import { useActionState, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type DictionaryState, lookupWordAction } from './actions';
import type { WordClass } from '@/server/dictionary/lookup';
import { addRecent, clearRecents, parseRecents, recentsSnapshot, subscribeRecents } from '@/lib/dictionaryRecents';

const NOT_FOUND_TEXT = 'This word is not in the AA Pro dictionary.';
const ALLOWED = /^[A-Za-z’'\- ]*$/;

function Senses({ groups, start }: { groups: WordClass[]; start: number }) {
  const offsets = groups.map((_, gi) => start + groups.slice(0, gi).reduce((n, g) => n + g.senses.length, 0));
  return (
    <>
      {groups.map((g, gi) => (
        <section key={`${g.partOfSpeech}-${gi}`} className="flex flex-col gap-2">
          <h3 className="m-0 text-[17px] font-bold text-on-surface-variant">{g.label}</h3>
          <ol className="m-0 flex flex-col gap-3 pl-6" start={offsets[gi]! + 1}>
            {g.senses.map((s, si) => (
              <li key={si} className="text-[17px] leading-7">
                <span>{s.definition}</span>
                {s.examples.map((x) => (
                  <p key={x} className="m-0 italic text-on-surface-variant">
                    “{x}”
                  </p>
                ))}
                {s.synonyms.length ? <p className="m-0 text-[15px]">Words like this: {s.synonyms.join(', ')}</p> : null}
                {s.antonyms.length ? <p className="m-0 text-[15px]">Opposite: {s.antonyms.join(', ')}</p> : null}
              </li>
            ))}
          </ol>
        </section>
      ))}
    </>
  );
}

/** E-1 Dictionary (PO-05): look-ups replace the result in place; the URL and history never change. */
export function DictionaryClient() {
  const [state, formAction, pending] = useActionState<DictionaryState, FormData>(lookupWordAction, { result: null });
  const [value, setValue] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const recents = parseRecents(useSyncExternalStore(subscribeRecents, recentsSnapshot, () => '[]'));
  const formRef = useRef<HTMLFormElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (state.result?.status === 'found') addRecent(state.result.entry.word);
    if (state.result) resultRef.current?.focus();
  }, [state]);

  const r = state.result;
  const hear = (word: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(word));
  };

  return (
    <div className="flex flex-col gap-6">
      <form
        ref={formRef}
        action={formAction}
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          if (!ALLOWED.test(value) || !value.trim()) {
            e.preventDefault();
            setHint(value.trim() ? 'Use letters only.' : 'Type a word first.');
          } else setHint(null);
        }}
      >
        <label htmlFor="dictionary-word" className="text-[17px] font-bold">
          Look up a word
        </label>
        <div className="flex flex-wrap gap-3">
          <input
            id="dictionary-word"
            name="word"
            type="text"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={40}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-describedby={hint ? 'dictionary-hint' : undefined}
            className="min-h-12 flex-1 rounded-full border-2 border-outline bg-surface-container-lowest px-5 text-[17px]"
          />
          <button
            type="submit"
            disabled={pending}
            className="min-h-12 rounded-full bg-primary px-6 text-[17px] font-bold text-on-primary disabled:opacity-60"
          >
            {pending ? 'Looking…' : 'Look up'}
          </button>
        </div>
        {hint ? (
          <p id="dictionary-hint" role="alert" className="m-0 text-[15px] text-error">
            {hint}
          </p>
        ) : null}
      </form>

      <div ref={resultRef} tabIndex={-1} aria-live="polite" data-testid="dictionary-result" className="outline-none">
        {r?.status === 'found' ? (
          <article
            aria-labelledby="dictionary-entry"
            className="flex flex-col gap-4 rounded-[24px] border border-card-border bg-surface-container-lowest p-5"
          >
            <div className="flex flex-wrap items-center gap-3">
              <h2 id="dictionary-entry" className="m-0 text-headline-sm">
                {r.entry.word}
              </h2>
              <button
                type="button"
                onClick={() => hear(r.entry.word)}
                className="min-h-12 rounded-full border-2 border-outline px-4 text-[15px] font-bold"
              >
                Hear it
              </button>
            </div>
            <Senses groups={r.entry.main} start={0} />
            {r.entry.more.length ? (
              <details>
                <summary className="min-h-12 cursor-pointer py-3 text-[17px] font-bold">More meanings</summary>
                <div className="flex flex-col gap-4">
                  <Senses groups={r.entry.more} start={r.entry.main.reduce((n, g) => n + g.senses.length, 0)} />
                </div>
              </details>
            ) : null}
            <p className="m-0 text-[13px] text-on-surface-variant">Meanings from Open English WordNet.</p>
          </article>
        ) : r?.status === 'not_found' ? (
          <p className="m-0 rounded-[20px] border border-dashed border-outline p-5 text-[17px]">{NOT_FOUND_TEXT}</p>
        ) : r?.status === 'error' ? (
          <p className="m-0 rounded-[20px] border border-outline p-5 text-[17px]">
            Something went wrong. Please try again.
          </p>
        ) : null}
      </div>

      {recents.length ? (
        <section aria-labelledby="dictionary-recent" className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <h2 id="dictionary-recent" className="m-0 text-[17px] font-bold">
              Recently looked up
            </h2>
            <button
              type="button"
              onClick={() => {
                clearRecents();
              }}
              className="min-h-12 rounded-full px-4 text-[15px] font-bold underline"
            >
              Clear
            </button>
          </div>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0" data-testid="dictionary-recents">
            {recents.map((w) => (
              <li key={w}>
                <button
                  type="button"
                  onClick={() => {
                    setValue(w);
                    // Submit after React has applied the value to the input.
                    setTimeout(() => formRef.current?.requestSubmit(), 0);
                  }}
                  className="min-h-12 rounded-full border-2 border-outline bg-surface-container-lowest px-4 text-[15px]"
                >
                  {w}
                </button>
              </li>
            ))}
          </ul>
          <p className="m-0 text-[13px] text-on-surface-variant">Only on this screen. They go when you close it.</p>
        </section>
      ) : null}
    </div>
  );
}
