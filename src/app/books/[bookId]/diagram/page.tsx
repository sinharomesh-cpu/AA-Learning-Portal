import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { DiagramSourceChooser, type DiagramSource } from '@/components/conceptDiagram/DiagramSourceChooser';
import { ConceptDiagramView } from '@/components/conceptDiagram/ConceptDiagramView';
import { AccessDenied } from '@/components/states/AccessDenied';
import { Wordmark } from '@/components/Wordmark';
import { getBookForViewer, noteRefusedBook } from '@/server/books';
import { readChapter, type PublishedDiagram } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { getViewer } from '@/server/session';

export const metadata: Metadata = { title: 'Concept diagram' };
export const dynamic = 'force-dynamic';

const HOME: Record<string, string> = { parent: '/parent', teacher: '/teacher', student: '/student' };
const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * RD-1 reader (NEW LOCAL IMPLEMENTATION): the published concept diagrams of one chapter for
 * whoever may read the book (getBookForViewer). Student: the parent's diagram and the teacher
 * publications current for that student, with source labels and a chooser. Parent (owner): their
 * own published diagram, and per child the teachers' publications, read-only. Parent who is a
 * guardian but not the owner: only the teachers' publications for their own children, read-only. Teacher in scope:
 * the parent's published diagram, read-only. Never drafts, superseded versions or other students'
 * publications (server/conceptDiagrams.readChapter).
 */
export default async function ChapterDiagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ bookId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (isDemoMode()) notFound();
  const viewer = await getViewer();
  if (!viewer) redirect('/sign-in');
  if (viewer.mfaPending) redirect('/security-check');
  if (viewer.role === 'teacher' && viewer.status === 'pending_approval') redirect('/teacher/status');
  const { bookId } = await params;
  const chapterId = (await searchParams).chapter;
  const book = await getBookForViewer(db(), viewer.id, bookId);
  const reading =
    book && typeof chapterId === 'string'
      ? await readChapter(db(), { id: viewer.id, role: viewer.role }, book, chapterId)
      : null;
  if (!book || !reading) {
    if (!book) await noteRefusedBook(db(), viewer.id, bookId);
    return (
      <main className="mx-auto flex min-h-screen max-w-[720px] flex-col gap-6 px-4 py-8">
        <Wordmark size={24} href={HOME[viewer.role] ?? '/'} />
        <AccessDenied viewerRole={viewer.role} />
      </main>
    );
  }
  const source = (p: PublishedDiagram, label: string): DiagramSource => ({
    key: `${p.source}-${p.authorName}-${p.version}`,
    label,
    version: p.version,
    publishedOn: day(p.publishedAt),
    content: p.content,
  });
  const studentSources: DiagramSource[] = [
    ...(reading.parent ? [source(reading.parent, 'From your parent')] : []),
    ...reading.teachers.map((t, i) => ({ ...source(t, `From your teacher, ${t.authorName}`), key: `teacher-${i}` })),
  ];
  const back = `/books/${book.id}?chapter=${reading.chapterId}`;
  return (
    <main className="mx-auto flex min-h-screen max-w-[1040px] flex-col gap-5 bg-surface px-4 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Wordmark size={24} href={HOME[viewer.role] ?? '/'} />
        <Link href={back} className="font-bold">
          Back to the chapter
        </Link>
      </div>
      <div className="flex flex-col gap-1">
        <p className="m-0 text-[15px] text-on-surface-variant">{book.title}</p>
        <h1 className="m-0 break-words text-headline-sm">Concept diagram: {reading.chapterTitle}</h1>
      </div>

      {viewer.role === 'student' ? (
        <DiagramSourceChooser chapterTitle={reading.chapterTitle} sources={studentSources} />
      ) : null}

      {viewer.role === 'teacher' ? (
        reading.parent ? (
          <section className="flex flex-col gap-3">
            <p className="m-0 inline-flex self-start rounded-full border border-primary/40 bg-primary-fixed/30 px-3 py-1 text-[13px] font-bold">
              From the student’s parent · version {reading.parent.version} · read only
            </p>
            <ConceptDiagramView
              content={reading.parent.content}
              idPrefix="parent-diagram"
              label={`Concept diagram for ${reading.chapterTitle}, from the student’s parent`}
            />
          </section>
        ) : (
          <p className="m-0 text-[15px]">The parent has not published a concept diagram for this chapter.</p>
        )
      ) : null}

      {viewer.role === 'parent' ? (
        <div className="flex flex-col gap-6">
          {/* A guardian who does not own the book has no diagram of their own here, and is not shown
              the owner's: only what the teachers shared with their child (read only). */}
          {book.isOwner ? (
            <section className="flex flex-col gap-3">
              <h2 className="m-0 font-headline text-[22px] font-bold">Your diagram</h2>
              {reading.parent ? (
                <ConceptDiagramView
                  content={reading.parent.content}
                  idPrefix="own-diagram"
                  label={`Your concept diagram for ${reading.chapterTitle}`}
                />
              ) : (
                <p className="m-0 text-[15px]">You have not published a concept diagram for this chapter.</p>
              )}
              {book.isOwner ? (
                <Link
                  href={`/parent/content/books/${book.id}/diagram/${reading.chapterId}`}
                  className="self-start font-bold underline"
                >
                  Write or edit your diagram
                </Link>
              ) : null}
            </section>
          ) : null}
          {!reading.perChild.length ? (
            <p className="m-0 text-[15px]">
              No teacher has shared a concept diagram for this chapter with your children.
            </p>
          ) : null}
          {reading.perChild.map((c) => (
            <section key={c.childId} className="flex flex-col gap-3">
              <h2 className="m-0 font-headline text-[22px] font-bold">Shared with {c.childName} by their teachers</h2>
              <DiagramSourceChooser
                chapterTitle={reading.chapterTitle}
                sources={c.teachers.map((t, i) => ({
                  ...source(t, `From ${t.authorName} (teacher) · read only`),
                  key: `t-${i}`,
                }))}
              />
            </section>
          ))}
        </div>
      ) : null}
    </main>
  );
}
