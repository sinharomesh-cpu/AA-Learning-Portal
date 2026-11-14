import type { Metadata } from 'next';
import Link from 'next/link';
import { AuthorDiagram, authorNotice } from '@/components/conceptDiagram/AuthorDiagram';
import { ConceptDiagramView } from '@/components/conceptDiagram/ConceptDiagramView';
import { AccessDenied } from '@/components/states/AccessDenied';
import { Panel } from '@/components/ui/Panel';
import { requireRole } from '@/server/authz';
import { getBookForViewer } from '@/server/books';
import { conceptDiagramsAuthoringReady, getAuthorView, readChapter } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';

export const metadata: Metadata = { title: 'Concept diagram' };
export const dynamic = 'force-dynamic';

/**
 * RD-1 teacher authoring (NEW LOCAL IMPLEMENTATION): the teacher's own diagram for one chapter in
 * scope, and the parent's PUBLISHED diagram read-only. Never the parent's draft, never another
 * teacher's content. Out of scope = the teacher's "not found".
 */
export default async function TeacherChapterDiagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ chapterId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const access = await requireRole('teacher');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  if (isDemoMode()) return <AccessDenied viewerRole="teacher" />;
  const { chapterId } = await params;
  const view = await getAuthorView(db(), access.viewer.id, chapterId);
  if (!view.ok) {
    if (view.error === 'unavailable') {
      return (
        <p role="note" className="m-0 text-[15px]">
          Concept diagrams are not available right now.
        </p>
      );
    }
    return <AccessDenied viewerRole="teacher" />;
  }
  const a = view.value.author;
  const ready = await conceptDiagramsAuthoringReady(db());
  const book = await getBookForViewer(db(), access.viewer.id, a.bookId);
  const reading = book ? await readChapter(db(), { id: access.viewer.id, role: 'teacher' }, book, chapterId) : null;
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <Link href="/teacher/diagrams" className="self-start font-bold">
        ‹ Concept diagrams
      </Link>
      <div className="flex flex-col gap-2">
        <p className="m-0 text-[15px] text-on-surface-variant">{a.bookTitle}</p>
        <h1 className="m-0 break-words text-headline-lg-mobile lg:text-headline-lg">
          Concept diagram: {a.chapterNumber}. {a.chapterTitle}
        </h1>
        <p className="m-0 max-w-[70ch] text-body-md text-on-surface-variant">
          Your own diagram. It is shared only with your students who have this book, when you publish. The parent’s
          diagram is separate: you can read their published version below, but not change it.
        </p>
      </div>
      <Panel id="teacher-own" title="Your diagram" level={2}>
        <AuthorDiagram view={view.value} authoringReady={ready} notice={authorNotice(await searchParams)} />
      </Panel>
      <Panel id="parent-published" title="From the parent" intro="Read only. Their published version." level={2}>
        {reading?.parent ? (
          <ConceptDiagramView
            content={reading.parent.content}
            idPrefix="parent-diagram"
            label={`Concept diagram for ${a.chapterTitle}, from the student’s parent`}
          />
        ) : (
          <p className="m-0 text-[15px]">The parent has not published a concept diagram for this chapter.</p>
        )}
        {book ? (
          <Link href={`/books/${book.id}?chapter=${chapterId}`} className="self-start font-bold underline">
            Open the chapter
          </Link>
        ) : null}
      </Panel>
    </div>
  );
}
