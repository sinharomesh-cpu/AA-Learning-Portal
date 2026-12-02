import { starterDiagram } from '@/lib/conceptDiagram';
import type { AuthorView } from '@/server/conceptDiagrams';
import { ConceptDiagramView } from './ConceptDiagramView';
import { DiagramEditor, StartDraft } from './DiagramEditor';
import { ShareLatest } from './PreviewPublish';

/**
 * RD-1 the author's own diagram for one chapter, for both roles (NEW LOCAL IMPLEMENTATION).
 * `view` comes from getAuthorView, which reads only this author's own series.
 */
export function AuthorDiagram({
  view,
  authoringReady,
  notice,
}: {
  view: AuthorView;
  authoringReady: boolean;
  /** From the page address after an action that closed the editor (validated by the page). */
  notice?: string | null;
}) {
  const { author, draft, published, teacher, history, limits } = view;
  const role = author.role;
  const date = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {notice ? (
        <p
          role="status"
          className="m-0 rounded-[16px] border border-success-border bg-success-container px-4 py-3 text-[15px] text-on-success-container"
        >
          {notice}
        </p>
      ) : null}
      {!authoringReady || !limits ? (
        <p
          role="note"
          className="m-0 rounded-[16px] border border-warning-border bg-warning-container px-4 py-3 text-[15px] text-on-warning-container"
        >
          Writing and publishing concept diagrams is not available right now. Published diagrams can still be read.
        </p>
      ) : draft ? (
        <DiagramEditor
          key={`${draft.version}`}
          chapterId={author.chapterId}
          version={draft.version}
          initial={draft.content.nodes.length ? draft.content : starterDiagram(author.chapterTitle)}
          stored={draft.content}
          limits={limits}
          role={role}
          publishable={
            role === 'parent' && !author.complete
              ? {
                  ok: false,
                  reason: 'You can keep a draft now. The chapter must be complete before its diagram is published.',
                }
              : { ok: true }
          }
          scopeCount={teacher?.scopeCount ?? 0}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <StartDraft
            chapterId={author.chapterId}
            label={
              published
                ? `Start version ${history[0]!.version + 1} from version ${published.version}`
                : 'Start a concept diagram'
            }
          />
          {role === 'teacher' && published && teacher && teacher.missingLatest > 0 ? (
            <ShareLatest chapterId={author.chapterId} version={published.version} missing={teacher.missingLatest} />
          ) : null}
        </div>
      )}

      {published ? (
        <section className="flex min-w-0 flex-col gap-3" aria-labelledby="author-published-h">
          <h3 id="author-published-h" className="m-0 font-headline text-[22px] font-bold">
            {role === 'teacher'
              ? `Your latest published version (${published.version})`
              : `Published version ${published.version}`}
          </h3>
          <p className="m-0 text-[15px] text-on-surface-variant">Published {date(published.publishedAt)}.</p>
          {published.takenDown ? (
            <p
              role="note"
              className="m-0 rounded-[16px] border border-error-border bg-error-container px-4 py-3 text-[15px] text-on-error-container"
            >
              AA Pro has taken this version down. Readers cannot see it at the moment. You can start a new version and
              publish that instead.
            </p>
          ) : null}
          <ConceptDiagramView
            content={published.content}
            idPrefix="author-published"
            label={`Your published concept diagram for ${author.chapterTitle}`}
          />
        </section>
      ) : null}

      {history.length ? (
        <details className="rounded-[20px] border border-card-border p-4">
          <summary className="min-h-11 cursor-pointer font-bold">Version history</summary>
          <ul className="m-0 mt-2 flex flex-col gap-1 pl-5 text-[15px]">
            {history.map((h) => (
              <li key={h.version}>
                Version {h.version}:{' '}
                {h.status === 'draft'
                  ? 'draft'
                  : h.status === 'superseded'
                    ? 'replaced by a later version'
                    : 'published'}
                {h.publishedAt ? `, ${date(h.publishedAt)}` : ''}
              </li>
            ))}
          </ul>
          <p className="m-0 mt-2 text-[13px] text-on-surface-variant">
            Version numbers are never reused, even after a draft is discarded.
          </p>
        </details>
      ) : null}
    </div>
  );
}

/** The confirmation shown after publishing or discarding (the editor has closed by then). */
export function authorNotice(params: Record<string, string | string[] | undefined>): string | null {
  const int = (v: unknown) => (typeof v === 'string' && /^[0-9]{1,6}$/.test(v) ? Number(v) : null);
  const v = int(params.published);
  const to = int(params.to);
  if (v)
    return to
      ? `Version ${v} is now shared with ${to} ${to === 1 ? 'student' : 'students'}.`
      : `Version ${v} is published.`;
  if (params.discarded === '1') return 'Draft discarded. Published versions are unchanged.';
  return null;
}
