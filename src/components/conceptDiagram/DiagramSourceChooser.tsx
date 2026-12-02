'use client';

import { useId, useState } from 'react';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { ConceptDiagramView } from './ConceptDiagramView';

export interface DiagramSource {
  key: string;
  /** The source label shown to the reader, e.g. "From your parent" or "From your teacher, Ms Rao". */
  label: string;
  version: number;
  publishedOn: string;
  content: DiagramContent;
}

/**
 * RD-1 reader with more than one published source (NEW LOCAL IMPLEMENTATION): each diagram is
 * labelled with where it came from, and the reader chooses which to look at. Only published
 * content ever reaches this component (server-side readers).
 */
export function DiagramSourceChooser({ chapterTitle, sources }: { chapterTitle: string; sources: DiagramSource[] }) {
  const uid = useId();
  const [chosen, setChosen] = useState(sources[0]?.key ?? '');
  const current = sources.find((s) => s.key === chosen) ?? sources[0];
  if (!current) return <p className="m-0 text-[15px]">No concept diagram has been shared for this chapter yet.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {sources.length > 1 ? (
        <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
          <legend className="mb-2 text-[15px] font-bold">Whose diagram do you want to see?</legend>
          {sources.map((s) => (
            <label
              key={s.key}
              className="flex min-h-12 cursor-pointer items-center gap-2 rounded-[14px] border border-card-border px-4 text-[15px] font-extrabold has-[:checked]:border-primary has-[:checked]:bg-primary has-[:checked]:text-on-primary has-[:focus-visible]:outline has-[:focus-visible]:outline-[3px] has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary"
            >
              <input
                type="radio"
                name={`${uid}-source`}
                value={s.key}
                checked={s.key === current.key}
                onChange={() => setChosen(s.key)}
                className="sr-only"
              />
              {s.label}
            </label>
          ))}
        </fieldset>
      ) : null}
      <p className="m-0 inline-flex self-start rounded-full border border-primary/40 bg-primary-fixed/30 px-3 py-1 text-[13px] font-bold">
        {current.label} · version {current.version} · {current.publishedOn}
      </p>
      <ConceptDiagramView
        key={current.key}
        content={current.content}
        idPrefix={`${uid}-${current.key}`}
        label={`Concept diagram for ${chapterTitle}, ${current.label.toLowerCase()}`}
      />
    </div>
  );
}
