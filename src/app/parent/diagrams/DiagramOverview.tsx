'use client';

import Link from 'next/link';
import { useId, useMemo, useState } from 'react';
import { StatusChip } from '@/components/StatusChip';
import { EmptyState } from '@/components/states/States';
import { Panel } from '@/components/ui/Panel';
import { INPUT } from '@/components/ui/styles';

/**
 * RD-1 parent overview: the two lists with search and filters. Display only. Every row was chosen
 * by the server for this parent; the filters narrow what is shown and never widen it. The links go
 * to the existing chapter page (own diagrams) and the existing shared reader (teachers' diagrams).
 */
export interface OwnRow {
  key: string;
  href: string;
  bookKey: string;
  bookTitle: string;
  subject: string;
  chapter: string;
  chapterComplete: boolean;
  /** When the open draft was started (the last-saved time is not recorded). */
  draft: { version: number; started: string } | null;
  published: { version: number; on: string; takenDown: boolean } | null;
}
export interface TeacherRow {
  key: string;
  href: string;
  childKey: string;
  childName: string;
  bookKey: string;
  bookTitle: string;
  ownBook: boolean;
  subject: string;
  chapter: string;
  teacherName: string;
  version: number;
  on: string;
}

type Status = 'all' | 'not_started' | 'draft' | 'published';
const STATUS: ReadonlyArray<readonly [Status, string]> = [
  ['all', 'Any status'],
  ['not_started', 'Not started'],
  ['draft', 'Draft'],
  ['published', 'Published'],
];

const ACTION =
  'inline-flex min-h-11 items-center justify-center rounded-full border-2 border-primary px-4 text-[15px] font-bold text-primary no-underline hover:bg-primary-fixed/40';
const ROW = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-[20px] border border-card-border p-4';

function groupBy<T>(rows: T[], key: (r: T) => string): Array<[string, T[]]> {
  const out = new Map<string, T[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return [...out.entries()];
}

export function DiagramOverview({ own, teacher }: { own: OwnRow[]; teacher: TeacherRow[] }) {
  const [text, setText] = useState('');
  const [subject, setSubject] = useState('all');
  const [status, setStatus] = useState<Status>('all');
  const ids = useId();
  const subjects = useMemo(
    () => [...new Set([...own.map((r) => r.subject), ...teacher.map((r) => r.subject)])].sort(),
    [own, teacher],
  );
  const q = text.trim().toLowerCase();
  const matches = (r: { bookTitle: string; chapter: string; subject: string }) =>
    (subject === 'all' || r.subject === subject) &&
    (!q || r.bookTitle.toLowerCase().includes(q) || r.chapter.toLowerCase().includes(q));
  const ownShown = own.filter(
    (r) =>
      matches(r) &&
      (status === 'all' ||
        (status === 'not_started' && !r.draft && !r.published) ||
        (status === 'draft' && r.draft !== null) ||
        (status === 'published' && r.published !== null)),
  );
  // The status filter is about the parent's own diagrams; a teacher's entry here is always published.
  const teacherShown = teacher.filter((r) => matches(r) && (status === 'all' || status === 'published'));
  const filtered = q !== '' || subject !== 'all' || status !== 'all';
  const clear = () => {
    setText('');
    setSubject('all');
    setStatus('all');
  };

  return (
    <div className="flex flex-col gap-6">
      <form
        role="search"
        aria-label="Find a concept diagram"
        onSubmit={(e) => e.preventDefault()}
        className="grid grid-cols-1 gap-3 rounded-[20px] border border-card-border bg-surface-container-lowest p-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_auto] lg:items-end"
      >
        <label className="flex min-w-0 flex-col gap-1.5 text-sm font-bold" htmlFor={`${ids}-q`}>
          Search by book or chapter
          <input
            id={`${ids}-q`}
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={100}
            autoComplete="off"
            className={`${INPUT} h-12`}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5 text-sm font-bold" htmlFor={`${ids}-subject`}>
          Subject
          <select
            id={`${ids}-subject`}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className={`${INPUT} h-12`}
          >
            <option value="all">Any subject</option>
            {subjects.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1.5 text-sm font-bold" htmlFor={`${ids}-status`}>
          Status of your diagram
          <select
            id={`${ids}-status`}
            value={status}
            onChange={(e) => setStatus(e.target.value as Status)}
            className={`${INPUT} h-12`}
          >
            {STATUS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={clear}
          disabled={!filtered}
          className="h-12 rounded-full border border-outline px-5 font-bold disabled:cursor-not-allowed disabled:opacity-50"
        >
          Clear
        </button>
        <p
          role="status"
          aria-live="polite"
          className="m-0 text-[13px] text-on-surface-variant sm:col-span-2 lg:col-span-4"
        >
          Showing {ownShown.length} of {own.length} {own.length === 1 ? 'chapter' : 'chapters'} of your books and{' '}
          {teacherShown.length} of {teacher.length} from teachers.
        </p>
      </form>

      <Panel
        id="my-diagrams"
        title="My concept diagrams"
        intro="One diagram per chapter of your own books. Your children who have the book, and their teachers for its subject, see only a version you publish."
        level={2}
      >
        {own.length === 0 ? (
          <EmptyState
            title="No chapters yet"
            action={
              <Link href="/parent/content" className="font-bold underline">
                Open the Content repository
              </Link>
            }
          >
            Concept diagrams are written for the chapters of your books. Add a book, then come back here.
          </EmptyState>
        ) : ownShown.length === 0 ? (
          <NoMatch onClear={clear} />
        ) : (
          groupBy(ownShown, (r) => r.bookKey).map(([bookKey, rows]) => (
            <section key={bookKey} aria-labelledby={`${ids}-b-${bookKey}`} className="flex flex-col gap-3">
              <h3 id={`${ids}-b-${bookKey}`} className="m-0 break-words font-headline text-[20px] font-bold">
                {rows[0]!.bookTitle}{' '}
                <span className="whitespace-nowrap text-[15px] font-medium text-on-surface-variant">
                  · {rows[0]!.subject}
                </span>
              </h3>
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {rows.map((r) => (
                  <OwnItem key={r.key} r={r} />
                ))}
              </ul>
            </section>
          ))
        )}
      </Panel>

      <Panel
        id="teacher-diagrams"
        title="From your children’s teachers"
        intro="Read only. Each child sees the version their teacher shared with them. You cannot change a teacher’s diagram, and a teacher’s unpublished work is never shown here."
        level={2}
      >
        {teacher.length === 0 ? (
          <EmptyState title="Nothing shared yet">
            When a teacher publishes a concept diagram for one of your children, it appears here.
          </EmptyState>
        ) : teacherShown.length === 0 ? (
          <NoMatch onClear={clear} />
        ) : (
          groupBy(teacherShown, (r) => r.childKey).map(([childKey, kid]) => (
            <section key={childKey} aria-labelledby={`${ids}-c-${childKey}`} className="flex flex-col gap-3">
              <h3 id={`${ids}-c-${childKey}`} className="m-0 break-words font-headline text-[20px] font-bold">
                {kid[0]!.childName}
              </h3>
              {groupBy(kid, (r) => `${r.subject}|${r.bookKey}`).map(([k, rows]) => (
                <div key={k} className="flex flex-col gap-2">
                  <h4 className="m-0 break-words text-[15px] font-bold text-on-surface-variant">
                    {rows[0]!.subject} · {rows[0]!.bookTitle}
                    {rows[0]!.ownBook ? '' : ' (added by another guardian)'}
                  </h4>
                  <ul className="m-0 flex list-none flex-col gap-3 p-0">
                    {rows.map((r) => (
                      <li key={r.key} className={ROW}>
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <strong className="break-words">{r.chapter}</strong>
                          <span className="break-words text-[15px]">
                            From {r.teacherName} (teacher) · version {r.version}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusChip kind="success">Published</StatusChip>
                            <StatusChip kind="neutral">Read only</StatusChip>
                            <span className="text-[13px] text-on-surface-variant">Published – {r.on}</span>
                          </div>
                        </div>
                        <Link
                          href={r.href}
                          className={ACTION}
                          aria-label={`Read ${r.teacherName}’s diagram for ${r.chapter}, shared with ${r.childName}`}
                        >
                          Read
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))
        )}
      </Panel>
    </div>
  );
}

function OwnItem({ r }: { r: OwnRow }) {
  const action = r.draft ? 'Continue editing' : r.published ? 'View or edit' : 'Create diagram';
  return (
    <li className={ROW}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <strong className="break-words">{r.chapter}</strong>
        <div className="flex flex-wrap items-center gap-2">
          {!r.draft && !r.published ? <StatusChip kind="neutral">Not started</StatusChip> : null}
          {r.published ? (
            r.published.takenDown ? (
              <StatusChip kind="error">Published · taken down by AA Pro</StatusChip>
            ) : (
              <StatusChip kind="success">Published · version {r.published.version}</StatusChip>
            )
          ) : null}
          {r.draft ? <StatusChip kind="warning">Draft · version {r.draft.version}</StatusChip> : null}
          {!r.chapterComplete ? <StatusChip kind="neutral">Chapter not complete</StatusChip> : null}
        </div>
        {r.published || r.draft ? (
          <p className="m-0 text-[13px] text-on-surface-variant">
            {[
              r.published ? `Published – ${r.published.on}` : null,
              r.draft ? `Draft started – ${r.draft.started}` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        ) : null}
        {!r.chapterComplete ? (
          <p className="m-0 text-[13px] text-on-surface-variant">
            A draft can be kept now. Publishing opens when the chapter is complete.
          </p>
        ) : null}
      </div>
      <Link href={r.href} className={ACTION} aria-label={`${action}: ${r.chapter}, ${r.bookTitle}`}>
        {action}
      </Link>
    </li>
  );
}

function NoMatch({ onClear }: { onClear: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-[15px]">
      <p className="m-0">Nothing matches your search and filters.</p>
      <button type="button" onClick={onClear} className="min-h-11 font-bold underline">
        Clear search and filters
      </button>
    </div>
  );
}
