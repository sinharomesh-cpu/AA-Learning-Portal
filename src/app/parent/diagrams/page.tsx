import type { Metadata } from 'next';
import Link from 'next/link';
import { AccessDenied } from '@/components/states/AccessDenied';
import { SUBJECTS } from '@/fixtures/subjects';
import type { SubjectId } from '@/fixtures/subjects';
import { requireRole } from '@/server/authz';
import { parentOwnDiagramOverview, parentTeacherPublications } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { DiagramOverview, type OwnRow, type TeacherRow } from './DiagramOverview';

export const metadata: Metadata = { title: 'Concept diagrams' };
export const dynamic = 'force-dynamic';

/**
 * RD-1 parent overview (PO approval 15 Nov 2026): one place to find the parent's own concept
 * diagrams across their books, and, read-only, what their children's teachers have published.
 * It only lists and links: writing and publishing stay on the existing chapter page, reading a
 * teacher's diagram stays on the existing shared reader. Both lists come from the server already
 * filtered to this parent (server/conceptDiagrams); nothing here is hidden by the browser.
 */
export default async function ParentDiagramsPage() {
  const access = await requireRole('parent');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  if (isDemoMode()) return <AccessDenied viewerRole="parent" />;
  const [own, teacher] = await Promise.all([
    parentOwnDiagramOverview(db(), access.viewer.id),
    parentTeacherPublications(db(), access.viewer.id),
  ]);
  const day = (d: Date) =>
    d.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: access.viewer.timeZone || 'UTC',
    });
  const subject = (s: string) => SUBJECTS[s as SubjectId]?.name ?? s;
  const ownRows: OwnRow[] = (own ?? []).map((r) => ({
    key: r.chapterId,
    href: `/parent/content/books/${r.bookId}/diagram/${r.chapterId}`,
    bookKey: r.bookId,
    bookTitle: r.bookTitle,
    subject: subject(r.subject),
    chapter: `${r.chapterNumber}. ${r.chapterTitle}`,
    chapterComplete: r.chapterComplete,
    draft: r.draft ? { version: r.draft.version, started: day(r.draft.startedAt) } : null,
    published: r.published
      ? { version: r.published.version, on: day(r.published.publishedAt), takenDown: r.published.takenDown }
      : null,
  }));
  // Children are grouped by an ordinal, not by their account id: the id is not needed in the page.
  const childOrdinal = new Map<string, string>();
  for (const r of teacher ?? [])
    if (!childOrdinal.has(r.childKey)) childOrdinal.set(r.childKey, `c${childOrdinal.size + 1}`);
  const teacherRows: TeacherRow[] = (teacher ?? []).map((r, i) => ({
    key: `t${i}`,
    href: `/books/${r.bookId}/diagram?chapter=${r.chapterId}`,
    childKey: childOrdinal.get(r.childKey)!,
    childName: r.childName,
    bookKey: r.bookId,
    bookTitle: r.bookTitle,
    ownBook: r.ownBook,
    subject: subject(r.subject),
    chapter: `${r.chapterNumber}. ${r.chapterTitle}`,
    teacherName: r.teacherName,
    version: r.version,
    on: day(r.publishedAt),
  }));
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <Link href="/parent" className="self-start font-bold">
        ‹ Family home
      </Link>
      <div className="flex max-w-[70ch] flex-col gap-1">
        <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Concept diagrams</h1>
        <p className="m-0 text-body-md text-on-surface-variant">
          Your own diagrams for the chapters of your books, and what your children’s teachers have shared with them.
        </p>
      </div>
      {own === null ? (
        <p role="note" className="m-0 text-[15px]">
          Concept diagrams are not available right now.
        </p>
      ) : (
        <DiagramOverview own={ownRows} teacher={teacherRows} />
      )}
    </div>
  );
}
