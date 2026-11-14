import type { Metadata } from 'next';
import Link from 'next/link';
import { AccessDenied } from '@/components/states/AccessDenied';
import { Panel } from '@/components/ui/Panel';
import { SUBJECTS } from '@/fixtures/subjects';
import type { SubjectId } from '@/fixtures/subjects';
import { requireRole } from '@/server/authz';
import { conceptDiagramsSchemaReady, teacherAuthorableChapters } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';

export const metadata: Metadata = { title: 'Concept diagrams' };
export const dynamic = 'force-dynamic';

/**
 * RD-1 teacher: the chapters they may write a concept diagram for now (NEW LOCAL IMPLEMENTATION):
 * complete chapters of published books given to a student linked to them in the book's subject.
 */
export default async function TeacherDiagramsPage() {
  const access = await requireRole('teacher');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  if (isDemoMode()) return <AccessDenied viewerRole="teacher" />;
  const ready = await conceptDiagramsSchemaReady(db());
  const chapters = ready ? await teacherAuthorableChapters(db(), access.viewer.id) : [];
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Concept diagrams</h1>
      <Panel
        id="diagram-chapters"
        title="Chapters you can write for"
        intro="From books your linked students have been given, in the subjects you teach them."
        level={2}
      >
        {!ready ? (
          <p role="note" className="m-0 text-[15px]">
            Concept diagrams are not available right now.
          </p>
        ) : chapters.length ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {chapters.map((c) => (
              <li
                key={c.chapterId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-card-border p-4"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-[13px] text-on-surface-variant">
                    {c.bookTitle} · {SUBJECTS[c.subject as SubjectId]?.name ?? c.subject}
                  </span>
                  <strong className="break-words">
                    {c.chapterNumber}. {c.chapterTitle}
                  </strong>
                  <span className="text-[13px] text-on-surface-variant">
                    {c.students} {c.students === 1 ? 'student' : 'students'}
                  </span>
                </div>
                <Link href={`/teacher/diagrams/${c.chapterId}`} className="min-h-11 font-bold underline">
                  Open
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-[15px]">
            No chapters yet. They appear when a linked student has been given a book in your subject.
          </p>
        )}
      </Panel>
    </div>
  );
}
