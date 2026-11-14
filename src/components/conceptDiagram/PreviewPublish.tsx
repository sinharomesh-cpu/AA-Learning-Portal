'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { Button } from '@/components/Button';
import { checkDiagram, type DiagramContent, type DiagramLimits } from '@/lib/conceptDiagram';
import { publishAction, type DiagramActionResult } from '@/app/diagrams/actions';
import { ConceptDiagramView } from './ConceptDiagramView';

/**
 * RD-1 shared preview and one-click publish (NEW LOCAL IMPLEMENTATION). Previews the SAVED draft
 * exactly as readers will see it. Teacher: no recipient checkboxes and no confirmation dialog
 * (PO decision); the server computes the students in scope at the moment of publishing and refuses
 * the whole publication if any of them is no longer authorised.
 */
export function PreviewPublish({
  chapterId,
  content,
  limits,
  role,
  dirty,
  publishable,
  scopeCount,
}: {
  chapterId: string;
  content: DiagramContent;
  limits: DiagramLimits;
  role: 'parent' | 'teacher';
  dirty: boolean;
  publishable: { ok: boolean; reason?: string };
  scopeCount: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const uid = useId();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<DiagramActionResult | null>(null);
  const check = checkDiagram(content, { limits, forPublish: true });
  const blocked = dirty
    ? 'Save your changes first: publishing uses the saved draft.'
    : !publishable.ok
      ? (publishable.reason ?? 'This diagram cannot be published yet.')
      : !check.ok
        ? check.problem
        : role === 'teacher' && scopeCount === 0
          ? 'None of your students has this book right now.'
          : null;
  return (
    <section
      aria-labelledby={`${uid}-h`}
      className="flex min-w-0 flex-col gap-4 rounded-[24px] border border-card-border p-4 sm:p-5"
    >
      <h3 id={`${uid}-h`} className="m-0 font-headline text-[22px] font-bold">
        Preview and publish
      </h3>
      <p className="m-0 text-[15px] text-on-surface-variant">
        {role === 'teacher'
          ? `Publishing shares this version with every student of yours who has this book now (${scopeCount} ${scopeCount === 1 ? 'student' : 'students'}). Each student keeps the version they already have until a newer one is shared with them.`
          : 'Publishing shows this version to your children who have this book, and to their teachers for this subject. Your previous published version becomes history.'}
      </p>
      <ConceptDiagramView content={content} idPrefix={`${uid}-preview`} label="Preview of your concept diagram" />
      {blocked ? (
        <p className="m-0 text-[15px] font-bold" role="note">
          {blocked}
        </p>
      ) : null}
      <Button
        className="self-start"
        inactive={pending || Boolean(blocked)}
        onClick={() => {
          if (pending || blocked) return;
          start(async () => {
            const r = await publishAction(chapterId);
            setResult(r);
            // The editor closes once the draft is published, so the confirmation goes on the page.
            if (r.ok) router.replace(`${pathname}?published=${r.version ?? 0}&to=${r.recipients ?? 0}`);
          });
        }}
      >
        {pending ? 'Publishing…' : role === 'teacher' ? 'Publish to my students' : 'Publish'}
      </Button>
      {result ? (
        <p
          role={result.ok ? 'status' : 'alert'}
          className={
            result.ok
              ? 'm-0 rounded-[16px] border border-success-border bg-success-container px-4 py-3 text-[15px] text-on-success-container'
              : 'm-0 rounded-[16px] border border-error bg-error-container px-4 py-3 text-[15px] text-on-error-container'
          }
        >
          {result.message}
        </p>
      ) : null}
    </section>
  );
}

/** Teacher, no draft: share the latest released version with students who joined the scope since. */
export function ShareLatest({ chapterId, version, missing }: { chapterId: string; version: number; missing: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<DiagramActionResult | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-[15px]">
        {missing === 1 ? '1 student of yours' : `${missing} students of yours`} with this book{' '}
        {missing === 1 ? 'does' : 'do'} not have version {version} yet.
      </p>
      <Button
        className="self-start"
        inactive={pending}
        onClick={() =>
          !pending &&
          start(async () => {
            const r = await publishAction(chapterId);
            setResult(r);
            // The editor closes once the draft is published, so the confirmation goes on the page.
            if (r.ok) router.replace(`${pathname}?published=${r.version ?? 0}&to=${r.recipients ?? 0}`);
          })
        }
      >
        {pending ? 'Publishing…' : `Publish version ${version} to my students`}
      </Button>
      {result ? (
        <p role={result.ok ? 'status' : 'alert'} className="m-0 text-[15px] font-bold">
          {result.message}
        </p>
      ) : null}
    </div>
  );
}
