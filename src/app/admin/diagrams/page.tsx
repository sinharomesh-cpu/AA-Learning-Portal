import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusChip } from '@/components/StatusChip';
import { AccessDenied } from '@/components/states/AccessDenied';
import { NotReadyYet } from '@/components/states/NotReadyYet';
import { Panel } from '@/components/ui/Panel';
import { SUBJECTS, type SubjectId } from '@/fixtures/subjects';
import { requireAdmin } from '@/server/authz';
import { listOversightChapters } from '@/server/conceptDiagramOversight';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';

export const metadata: Metadata = { title: 'Concept diagrams' };
export const dynamic = 'force-dynamic';

/**
 * RD-1 oversight, list: chapters with at least one published concept diagram. Super Admin, or an
 * Admin holding "Concept diagram oversight". Opening this page is recorded in the audit log.
 */
export default async function AdminDiagramsPage() {
  const access = await requireAdmin('content_oversight');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  if (isDemoMode()) {
    return (
      <NotReadyYet
        title="Concept diagrams"
        body="Oversight works with real accounts. The sample preview has no concept diagrams."
        homeHref="/admin"
        homeLabel="Go to admin home"
      />
    );
  }
  const chapters = await listOversightChapters(db(), access.viewer.id);
  if (!chapters) return <AccessDenied viewerRole={access.viewer.role} />;
  return (
    <div className="mx-auto flex max-w-[1180px] flex-col gap-6">
      <div className="flex max-w-[75ch] flex-col gap-2">
        <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Concept diagrams</h1>
        <p className="m-0 text-body-md text-on-surface-variant">
          Published concept diagrams written by parents and teachers. You can read them and, with a reason, take a
          version down or restore it. You cannot edit or delete anything, and drafts are never shown. Every visit and
          every action here is recorded in the audit log.
        </p>
      </div>
      <Panel id="oversight-chapters" title="Chapters with published diagrams" level={2}>
        {chapters.length ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {chapters.map((c) => (
              <li
                key={c.chapterId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-card-border p-4"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-[13px] text-on-surface-variant">
                    {c.bookTitle} · {SUBJECTS[c.subject as SubjectId]?.name ?? c.subject} · book of {c.ownerName}
                  </span>
                  <strong className="break-words">
                    {c.chapterNumber}. {c.chapterTitle}
                  </strong>
                  <span className="text-[13px] text-on-surface-variant">
                    {c.released} published {c.released === 1 ? 'version' : 'versions'}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  {c.takenDown ? <StatusChip kind="error">{c.takenDown} taken down</StatusChip> : null}
                  <Link href={`/admin/diagrams/${c.chapterId}`} className="min-h-11 font-bold underline">
                    Open
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-[15px]">No concept diagram has been published yet.</p>
        )}
      </Panel>
    </div>
  );
}
