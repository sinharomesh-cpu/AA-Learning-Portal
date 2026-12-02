import type { Metadata } from 'next';
import Link from 'next/link';
import { ConceptDiagramView } from '@/components/conceptDiagram/ConceptDiagramView';
import { StatusChip } from '@/components/StatusChip';
import { AccessDenied } from '@/components/states/AccessDenied';
import { Panel } from '@/components/ui/Panel';
import { requireAdmin } from '@/server/authz';
import { readOversightChapter } from '@/server/conceptDiagramOversight';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { TakedownForm } from '../OversightForms';

export const metadata: Metadata = { title: 'Concept diagram oversight' };
export const dynamic = 'force-dynamic';

const when = (d: Date) =>
  d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }) + ' UTC';

/**
 * RD-1 oversight, one chapter: every released version by every author (never a draft), with its
 * takedown state and history, and the takedown or restore form. Each visit is audited.
 */
export default async function AdminChapterDiagramsPage({ params }: { params: Promise<{ chapterId: string }> }) {
  const access = await requireAdmin('content_oversight');
  if (!access.allowed || isDemoMode()) return <AccessDenied viewerRole={access.viewer.role} />;
  const { chapterId } = await params;
  const view = await readOversightChapter(db(), access.viewer.id, chapterId);
  if (!view) return <AccessDenied viewerRole={access.viewer.role} />;
  return (
    <div className="mx-auto flex max-w-[1180px] flex-col gap-6">
      <Link href="/admin/diagrams" className="self-start font-bold">
        ‹ Concept diagrams
      </Link>
      <div className="flex flex-col gap-1">
        <p className="m-0 text-[15px] text-on-surface-variant">{view.bookTitle}</p>
        <h1 className="m-0 break-words text-headline-lg-mobile lg:text-headline-lg">
          {view.chapterNumber}. {view.chapterTitle}
        </h1>
      </div>
      {view.versions.length === 0 ? <p className="m-0 text-[15px]">No published version for this chapter.</p> : null}
      {view.versions.map((v) => {
        const who = `version ${v.version} by ${v.authorName}`;
        return (
          <Panel
            key={v.diagramId}
            id={`v-${v.diagramId}`}
            title={`${v.authorRole === 'teacher' ? 'Teacher' : 'Parent'}: ${v.authorName} · version ${v.version}`}
            level={2}
          >
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip kind={v.takedown ? 'error' : v.status === 'published' ? 'success' : 'neutral'}>
                {v.takedown
                  ? 'Taken down: hidden from readers'
                  : v.status === 'published'
                    ? 'Published'
                    : 'Replaced by a later version'}
              </StatusChip>
              <span className="text-[14px] text-on-surface-variant">
                Published {when(v.publishedAt)}
                {v.authorRole === 'teacher'
                  ? ` · ${v.currentStudents} ${v.currentStudents === 1 ? 'student has' : 'students have'} this version now`
                  : ''}
              </span>
            </div>
            {v.takedown ? (
              <p className="m-0 rounded-[16px] border border-error-border bg-error-container px-4 py-3 text-[15px] text-on-error-container">
                Taken down by {v.takedown.by}, {when(v.takedown.at)}. Reason: {v.takedown.reason}
              </p>
            ) : null}
            <ConceptDiagramView content={v.content} idPrefix={`o-${v.diagramId}`} label={`Concept diagram, ${who}`} />
            <TakedownForm
              diagramId={v.diagramId}
              chapterId={chapterId}
              mode={v.takedown ? 'restore' : 'down'}
              who={who}
            />
            {v.history.length ? (
              <details className="rounded-[16px] border border-card-border p-3">
                <summary className="min-h-11 cursor-pointer font-bold">Earlier takedowns of this version</summary>
                <ul className="m-0 mt-2 flex flex-col gap-2 pl-5 text-[15px]">
                  {v.history.map((h, i) => (
                    <li key={i}>
                      Taken down by {h.by}, {when(h.at)}: {h.reason}
                      <br />
                      Restored by {h.restoredBy}, {when(h.restoredAt)}: {h.restoreReason}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </Panel>
        );
      })}
    </div>
  );
}
