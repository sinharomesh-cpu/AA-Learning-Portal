import type { Metadata } from 'next';
import Link from 'next/link';
import { AuthorDiagram, authorNotice } from '@/components/conceptDiagram/AuthorDiagram';
import { DiagramSourceChooser } from '@/components/conceptDiagram/DiagramSourceChooser';
import { AccessDenied } from '@/components/states/AccessDenied';
import { Panel } from '@/components/ui/Panel';
import { requireRole } from '@/server/authz';
import { getBookForViewer } from '@/server/books';
import { conceptDiagramsAuthoringReady, getAuthorView, readChapter } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';

export const metadata: Metadata = { title: 'Concept diagram' };
export const dynamic = 'force-dynamic';

const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * RD-1 parent authoring (NEW LOCAL IMPLEMENTATION): the parent's own concept diagram for one
 * chapter of their book (drafts allowed on an incomplete chapter), and, read-only and per child,
 * what the children's teachers have published for it. The parent never sees a teacher's draft.
 */
export default async function ParentChapterDiagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ bookId: string; chapterId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const access = await requireRole('parent');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  if (isDemoMode()) return <AccessDenied viewerRole="parent" />;
  const { bookId, chapterId } = await params;
  const view = await getAuthorView(db(), access.viewer.id, chapterId);
  if (!view.ok) {
    if (view.error === 'unavailable') {
      return (
        <p role="note" className="m-0 text-[15px]">
          Concept diagrams are not available right now.
        </p>
      );
    }
    return <AccessDenied viewerRole="parent" />;
  }
  if (view.value.author.bookId !== bookId) return <AccessDenied viewerRole="parent" />;
  const ready = await conceptDiagramsAuthoringReady(db());
  const book = await getBookForViewer(db(), access.viewer.id, bookId);
  const reading = book ? await readChapter(db(), { id: access.viewer.id, role: 'parent' }, book, chapterId) : null;
  const a = view.value.author;
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <Link href={`/parent/content/books/${bookId}`} className="self-start font-bold">
        ‹ {a.bookTitle}
      </Link>
      <div className="flex flex-col gap-2">
        <h1 className="m-0 break-words text-headline-lg-mobile lg:text-headline-lg">
          Concept diagram: {a.chapterNumber}. {a.chapterTitle}
        </h1>
        <p className="m-0 max-w-[70ch] text-body-md text-on-surface-variant">
          Your own diagram for this chapter. Your children who have this book, and their teachers for this subject, see
          only the version you publish. Teachers write their own diagrams separately; you cannot change theirs and they
          cannot change yours.
        </p>
      </div>
      <Panel id="own-diagram" title="Your diagram" level={2}>
        <AuthorDiagram view={view.value} authoringReady={ready} notice={authorNotice(await searchParams)} />
      </Panel>
      <Panel
        id="teacher-diagrams"
        title="From your children’s teachers"
        intro="Read only. Each child sees the version their teacher shared with them."
        level={2}
      >
        {reading?.perChild.length ? (
          reading.perChild.map((c) => (
            <section key={c.childId} className="flex flex-col gap-3">
              <h3 className="m-0 font-headline text-[20px] font-bold">{c.childName}</h3>
              <DiagramSourceChooser
                chapterTitle={a.chapterTitle}
                sources={c.teachers.map((t, i) => ({
                  key: `t-${i}`,
                  label: `From ${t.authorName} (teacher) · read only`,
                  version: t.version,
                  publishedOn: day(t.publishedAt),
                  content: t.content,
                }))}
              />
            </section>
          ))
        ) : (
          <p className="m-0 text-[15px]">
            No teacher has shared a concept diagram for this chapter with your children.
          </p>
        )}
      </Panel>
    </div>
  );
}
