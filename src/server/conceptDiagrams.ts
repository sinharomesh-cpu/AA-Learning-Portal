import 'server-only';
import { writeAudit } from './auth/audit';
import { conceptDiagramSchemaMatches } from './conceptDiagramSchema';
import type { Db, Sql, Tx } from './db/client';
import { withConflictRetry } from './db/conflictRetry';
import {
  checkDiagram,
  type DiagramContent,
  type DiagramLimits,
  type DiagramLink,
  type DiagramNode,
} from '@/lib/conceptDiagram';

/**
 * RD-1 Concept Diagram, dual author (Parent + Teacher). NEW LOCAL IMPLEMENTATION (13 Nov 2026),
 * built on the local SQL candidate v8; not recovered code.
 *
 * Security (SEC-1, SEC-2):
 * - The actor is ALWAYS the authenticated session account, passed in by the server action; its
 *   role is read from the database here, never from the browser.
 * - Every draft and version query is filtered by author_id = actor. No function accepts an author,
 *   teacher or student id from the client.
 * - authorChapter() decides who may author a chapter: the parent = the active owner of the
 *   unarchived book (an incomplete chapter is allowed for a parent draft); a teacher = currently in
 *   scope (concept_diagram_teacher_scope: approved active teacher, active link in the book's
 *   subject, book given to that student and published, chapter complete).
 * - Teacher publication recipients are computed on the server at publish time, inside the same
 *   transaction as the publication, and checked again row by row by the database.
 * - A version under takedown (conceptDiagramOversight.ts) is hidden from every reader.
 * - Readers see only published content: a parent's current published version, and the teacher
 *   publications that are current FOR THE STUDENT concerned. Never a draft, a superseded version or
 *   another student's publication.
 */

export type Role = 'parent' | 'teacher';

export type DiagramError =
  | 'unavailable' // schema or D1 configuration not ready
  | 'not_found' // nothing this actor may author or see here (also hides other authors' content)
  | 'no_draft'
  | 'draft_exists'
  | 'invalid'
  | 'too_many'
  | 'no_recipients'
  | 'publish_refused'
  | 'busy';

export type DiagramResult<T = null> = { ok: true; value: T } | { ok: false; error: DiagramError; detail?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = <T>(error: DiagramError, detail?: string): DiagramResult<T> => ({ ok: false, error, detail });

// ---------------------------------------------------------------- readiness (D1 Option A)

// The takedown table is required for reading: without it a version under takedown could not be
// recognised, so readers fail closed.
const READ_TABLES = ['chapter_concept_diagrams', 'concept_nodes', 'concept_links', 'concept_diagram_takedowns'];

/** SQL fragment: this diagram (alias d) has no active takedown. Every reader query carries it. */
const notTakenDown = (sql: Db) =>
  sql`NOT EXISTS (SELECT 1 FROM concept_diagram_takedowns t WHERE t.diagram_id = d.id AND t.restored_at IS NULL)`;

/** Readers: the content tables exist (published diagrams stay readable without D1). */
export async function conceptDiagramsReadable(sql: Db): Promise<boolean> {
  const [r] = await sql<Array<{ ok: boolean }>>`
    SELECT bool_and(to_regclass('public.' || x) IS NOT NULL) AS ok FROM unnest(${READ_TABLES}::text[]) AS x`;
  return r?.ok === true;
}

/** Teacher publications can be read (per-student ledger present). */
async function publicationsReadable(sql: Db): Promise<boolean> {
  const [r] = await sql<
    Array<{ ok: boolean }>
  >`SELECT to_regclass('public.concept_diagram_publications') IS NOT NULL AS ok`;
  return r?.ok === true;
}

/** The whole dual-author schema matches the reviewed candidate exactly (fail-closed). */
export async function conceptDiagramsSchemaReady(sql: Db): Promise<boolean> {
  return conceptDiagramSchemaMatches(sql);
}

/**
 * Navigation only: whether links and menu items to concept diagrams are shown at all. True only
 * when the schema is installed and matches; never in the sample preview (the caller checks demo
 * mode). The answer is remembered for 30 seconds per server process, because it is asked on every
 * page of the teacher shell. It grants nothing: every page and action runs its own checks.
 */
let offered: { at: number; value: boolean } | null = null;
// Performance (27 Dec 2026): callers that miss the remembered answer at the same moment (the shell
// and the page in one request) share one check instead of each running the catalog queries.
let checking: Promise<boolean> | null = null;
export async function conceptDiagramsOffered(sql: Db, now = Date.now()): Promise<boolean> {
  if (offered && now - offered.at < 30_000) return offered.value;
  if (checking) return checking;
  checking = (async () => {
    let value = false;
    try {
      value = await conceptDiagramSchemaMatches(sql);
    } catch {
      value = false; // fail closed: no link if the check itself fails
    }
    offered = { at: now, value };
    return value;
  })();
  try {
    return await checking;
  } finally {
    checking = null;
  }
}

/** The D1 limits, read from the database configuration function; null when not configured. */
export async function conceptDiagramLimits(sql: Db): Promise<DiagramLimits | null> {
  const [exists] = await sql<Array<{ ok: boolean }>>`
    SELECT to_regprocedure('public.concept_diagram_limits()') IS NOT NULL AS ok`;
  if (!exists?.ok) return null;
  const [r] = await sql<Array<{ max_nodes: number; max_links: number }>>`SELECT * FROM public.concept_diagram_limits()`;
  if (!r || !Number.isInteger(r.max_nodes) || !Number.isInteger(r.max_links)) return null;
  return { maxNodes: r.max_nodes, maxLinks: r.max_links };
}

/** Create, edit, preview, discard: schema ready AND D1 configured (Option A: no interim mode). */
export async function conceptDiagramsAuthoringReady(sql: Db): Promise<boolean> {
  return (await conceptDiagramsSchemaReady(sql)) && (await conceptDiagramLimits(sql)) !== null;
}

/** Publish: the same as authoring (the database also refuses without D1). */
export async function conceptDiagramsPublicationReady(sql: Db): Promise<boolean> {
  return conceptDiagramsAuthoringReady(sql);
}

// ---------------------------------------------------------------- who may author

export interface AuthorChapter {
  role: Role;
  chapterId: string;
  chapterTitle: string;
  chapterNumber: number;
  complete: boolean;
  bookId: string;
  bookTitle: string;
  subject: string;
}

async function actorRole(sql: Db, actorId: string): Promise<Role | null> {
  if (!UUID.test(actorId)) return null;
  const [a] = await sql<Array<{ role: string }>>`SELECT role FROM accounts WHERE id = ${actorId} AND status = 'active'`;
  return a?.role === 'parent' || a?.role === 'teacher' ? a.role : null;
}

/** Role-aware: may this (session) actor author this chapter's diagram now? null = no. */
export async function authorChapter(sql: Db, actorId: string, chapterId: string): Promise<AuthorChapter | null> {
  if (!UUID.test(actorId) || !UUID.test(chapterId)) return null;
  const role = await actorRole(sql, actorId);
  if (!role) return null;
  type Row = {
    id: string;
    title: string;
    number: number;
    complete: boolean;
    book_id: string;
    book_title: string;
    subject: string;
  };
  let row: Row | undefined;
  if (role === 'parent') {
    [row] = await sql<Row[]>`
      SELECT c.id, c.title, c.number, c.complete, b.id AS book_id, b.title AS book_title, b.subject
      FROM book_chapters c JOIN books b ON b.id = c.book_id
      WHERE c.id = ${chapterId} AND b.owner_id = ${actorId} AND c.archived_at IS NULL AND b.archived_at IS NULL`;
  } else {
    [row] = await sql<Row[]>`
      SELECT c.id, c.title, c.number, c.complete, b.id AS book_id, b.title AS book_title, b.subject
      FROM book_chapters c JOIN books b ON b.id = c.book_id
      WHERE c.id = ${chapterId}
        AND EXISTS (SELECT 1 FROM concept_diagram_teacher_scope(${actorId}::uuid, ${chapterId}::uuid))`;
  }
  return row
    ? {
        role,
        chapterId: row.id,
        chapterTitle: row.title,
        chapterNumber: row.number,
        complete: row.complete,
        bookId: row.book_id,
        bookTitle: row.book_title,
        subject: row.subject,
      }
    : null;
}

// ---------------------------------------------------------------- loading content

interface DiagramRow {
  id: string;
  version: number;
  status: 'draft' | 'published' | 'superseded';
  source_note: string | null;
  published_at: Date | null;
}

export async function contentOf(sql: Db, diagramId: string, sourceNote: string | null): Promise<DiagramContent> {
  const nodes = await sql<
    Array<{
      node_key: string;
      parent_key: string | null;
      position: number;
      title: string;
      explanation: string;
      example: string | null;
      source: string | null;
      link_label: string | null;
    }>
  >`SELECT node_key, parent_key, position, title, explanation, example, source, link_label
    FROM concept_nodes WHERE diagram_id = ${diagramId} ORDER BY parent_key NULLS FIRST, position, node_key`;
  const links = await sql<Array<{ link_key: string; from_key: string; to_key: string; label: string }>>`
    SELECT link_key, from_key, to_key, label FROM concept_links WHERE diagram_id = ${diagramId} ORDER BY link_key`;
  return {
    nodes: nodes.map((n): DiagramNode => ({
      id: n.node_key,
      parentId: n.parent_key,
      position: n.position,
      title: n.title,
      explanation: n.explanation,
      example: n.example,
      source: n.source,
      linkLabel: n.link_label,
    })),
    links: links.map((l): DiagramLink => ({ id: l.link_key, from: l.from_key, to: l.to_key, label: l.label })),
    sourceNote,
  };
}

export interface AuthorView {
  author: AuthorChapter;
  draft: { version: number; content: DiagramContent } | null;
  /** Parent: the current published version. Teacher: the latest released version. */
  published: { version: number; publishedAt: Date; content: DiagramContent; takenDown: boolean } | null;
  /** Teacher only: students in scope now, and how many of them do not yet have the latest version. */
  teacher: { scopeCount: number; missingLatest: number } | null;
  /** Version history of THIS author's series (numbers and states only). */
  history: Array<{ version: number; status: string; publishedAt: Date | null }>;
  limits: DiagramLimits | null;
}

/** The author's own state for a chapter. Only rows with author_id = actor are ever read. */
export async function getAuthorView(sql: Sql, actorId: string, chapterId: string): Promise<DiagramResult<AuthorView>> {
  if (!(await conceptDiagramsSchemaReady(sql))) return fail('unavailable');
  const author = await authorChapter(sql, actorId, chapterId);
  if (!author) return fail('not_found');
  const rows = await sql<DiagramRow[]>`
    SELECT id, version, status, source_note, published_at FROM chapter_concept_diagrams
    WHERE chapter_id = ${chapterId} AND author_id = ${actorId} ORDER BY version DESC`;
  const draftRow = rows.find((r) => r.status === 'draft');
  const pubRow = rows.find((r) => r.status === 'published'); // parent: the one current; teacher: newest released
  // The author is told that their version is under takedown (not why, and not by whom).
  const [down] = pubRow
    ? await sql`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${pubRow.id} AND restored_at IS NULL`
    : [];
  let teacher: AuthorView['teacher'] = null;
  if (author.role === 'teacher') {
    const [s] = await sql<Array<{ n: number }>>`
      SELECT count(DISTINCT x)::int AS n FROM concept_diagram_teacher_scope(${actorId}::uuid, ${chapterId}::uuid) AS x`;
    const [m] = await sql<Array<{ n: number }>>`
      SELECT count(DISTINCT x)::int AS n FROM concept_diagram_teacher_scope(${actorId}::uuid, ${chapterId}::uuid) AS x
      WHERE NOT EXISTS (SELECT 1 FROM concept_diagram_publications p
                        WHERE p.diagram_id = ${pubRow?.id ?? null}::uuid AND p.student_id = x AND p.superseded_at IS NULL)`;
    teacher = { scopeCount: s?.n ?? 0, missingLatest: pubRow && !down ? (m?.n ?? 0) : 0 };
  }
  return {
    ok: true,
    value: {
      author,
      draft: draftRow
        ? { version: draftRow.version, content: await contentOf(sql, draftRow.id, draftRow.source_note) }
        : null,
      published: pubRow
        ? {
            version: pubRow.version,
            publishedAt: pubRow.published_at!,
            content: await contentOf(sql, pubRow.id, pubRow.source_note),
            takenDown: Boolean(down),
          }
        : null,
      teacher,
      history: rows.map((r) => ({ version: r.version, status: r.status, publishedAt: r.published_at })),
      limits: await conceptDiagramLimits(sql),
    },
  };
}

// ---------------------------------------------------------------- authoring (own series only)

function mapDbError(e: unknown): DiagramResult<never> | null {
  const code = (e as { code?: string }).code;
  if (code === '42501') return fail('not_found'); // the database refused the author (scope lost)
  if (code === '23514' || code === '23505' || code === '23503' || code === '22001') {
    return fail('invalid', (e as Error).message.replace(/^.*: /, '').slice(0, 160));
  }
  return null;
}

async function retrying<T>(label: string, run: () => Promise<DiagramResult<T>>): Promise<DiagramResult<T>> {
  try {
    const r = await withConflictRetry(run, { label: `concept diagram ${label}` });
    return r.ok ? r.value : fail('busy');
  } catch (e) {
    const mapped = mapDbError(e);
    if (mapped) return mapped;
    throw e;
  }
}

/** Starts the actor's own draft (copying the actor's OWN latest released version, if any). */
export async function startDraft(
  sql: Sql,
  actorId: string,
  chapterId: string,
): Promise<DiagramResult<{ version: number }>> {
  if (!(await conceptDiagramsAuthoringReady(sql))) return fail('unavailable');
  return retrying('start', async () => {
    const author = await authorChapter(sql, actorId, chapterId);
    if (!author) return fail('not_found');
    return sql.begin(async (tx): Promise<DiagramResult<{ version: number }>> => {
      const [existing] = await tx`
        SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${chapterId} AND author_id = ${actorId} AND status = 'draft'`;
      if (existing) return fail('draft_exists');
      const [d] = await tx<Array<{ id: string }>>`SELECT concept_diagram_new_draft(${chapterId}, ${actorId}) AS id`;
      const [v] = await tx<
        Array<{ version: number }>
      >`SELECT version FROM chapter_concept_diagrams WHERE id = ${d!.id}`;
      return { ok: true, value: { version: v!.version } };
    });
  });
}

async function ownDraft(tx: Tx, actorId: string, chapterId: string): Promise<{ id: string } | null> {
  const [d] = await tx<Array<{ id: string }>>`
    SELECT id FROM chapter_concept_diagrams
    WHERE chapter_id = ${chapterId} AND author_id = ${actorId} AND status = 'draft' FOR UPDATE`;
  return d ?? null;
}

/** Replaces the concepts and links of the actor's OWN draft. */
export async function saveDraft(
  sql: Sql,
  actorId: string,
  chapterId: string,
  input: DiagramContent,
): Promise<DiagramResult> {
  if (!(await conceptDiagramsAuthoringReady(sql))) return fail('unavailable');
  const limits = await conceptDiagramLimits(sql);
  const content = normalise(input);
  if (!content) return fail('invalid', 'The diagram could not be read.');
  if (limits && (content.nodes.length > limits.maxNodes || content.links.length > limits.maxLinks)) {
    return fail('too_many', `${limits.maxNodes}:${limits.maxLinks}`);
  }
  const check = checkDiagram(content, { limits, forPublish: false });
  if (!check.ok) return fail('invalid', check.problem);
  return retrying('save', async () => {
    const author = await authorChapter(sql, actorId, chapterId);
    if (!author) return fail('not_found');
    return sql.begin(async (tx): Promise<DiagramResult> => {
      const d = await ownDraft(tx, actorId, chapterId);
      if (!d) return fail('no_draft');
      await tx`SET CONSTRAINTS ALL DEFERRED`;
      await tx`DELETE FROM concept_links WHERE diagram_id = ${d.id}`;
      await tx`DELETE FROM concept_nodes WHERE diagram_id = ${d.id}`;
      for (const n of content.nodes) {
        await tx`
          INSERT INTO concept_nodes (diagram_id, node_key, parent_key, position, title, explanation, example, source, link_label)
          VALUES (${d.id}, ${n.id}, ${n.parentId}, ${n.position}, ${n.title.trim()}, ${n.explanation.trim()},
                  ${n.example?.trim() || null}, ${n.source?.trim() || null}, ${n.linkLabel?.trim() || null})`;
      }
      for (const l of content.links) {
        await tx`INSERT INTO concept_links (diagram_id, link_key, from_key, to_key, label)
                 VALUES (${d.id}, ${l.id}, ${l.from}, ${l.to}, ${l.label.trim()})`;
      }
      await tx`UPDATE chapter_concept_diagrams SET source_note = ${content.sourceNote?.trim() || null}
               WHERE id = ${d.id} AND author_id = ${actorId} AND status = 'draft'`;
      await tx`SET CONSTRAINTS ALL IMMEDIATE`;
      return { ok: true, value: null };
    });
  });
}

/** Throws away the actor's OWN draft. Published history is never touched. */
export async function discardDraft(
  sql: Sql,
  actorId: string,
  chapterId: string,
  now = new Date(),
): Promise<DiagramResult> {
  if (!(await conceptDiagramsAuthoringReady(sql))) return fail('unavailable');
  return retrying('discard', async () => {
    const author = await authorChapter(sql, actorId, chapterId);
    if (!author) return fail('not_found');
    return sql.begin(async (tx): Promise<DiagramResult> => {
      const rows = await tx<Array<{ version: number }>>`
        DELETE FROM chapter_concept_diagrams
        WHERE chapter_id = ${chapterId} AND author_id = ${actorId} AND status = 'draft' RETURNING version`;
      if (!rows.length) return fail('no_draft');
      await writeAudit(
        tx,
        {
          type: 'CONCEPT_DIAGRAM_DRAFT_DISCARDED',
          outcome: 'success',
          actorId,
          details: { chapterId, version: rows[0]!.version },
        },
        now,
      );
      return { ok: true, value: null };
    });
  });
}

/**
 * Publish (one click). Parent: the draft becomes the published version (the previous one becomes
 * history). Teacher: the draft (if any) is released, then the LATEST released version is published
 * to every student in the teacher's scope NOW, computed here inside the transaction; the database
 * checks each recipient again and refuses the whole publication if any is no longer authorised.
 */
export async function publish(
  sql: Sql,
  actorId: string,
  chapterId: string,
  now = new Date(),
): Promise<DiagramResult<{ version: number; recipients: number }>> {
  if (!(await conceptDiagramsPublicationReady(sql))) return fail('unavailable');
  const limits = await conceptDiagramLimits(sql);
  return retrying('publish', async () => {
    const author = await authorChapter(sql, actorId, chapterId);
    if (!author) return fail('not_found');
    return sql.begin(async (tx): Promise<DiagramResult<{ version: number; recipients: number }>> => {
      const draft = await ownDraft(tx, actorId, chapterId);
      if (author.role === 'parent') {
        if (!draft) return fail('no_draft');
        if (!author.complete)
          return fail('publish_refused', 'The chapter must be complete before its diagram is published.');
        const content = await contentOf(tx, draft.id, null);
        const check = checkDiagram(content, { limits, forPublish: true });
        if (!check.ok) return fail('invalid', check.problem);
        const [v] = await tx<Array<{ version: number }>>`
          UPDATE chapter_concept_diagrams SET status = 'published', published_by = ${actorId}
          WHERE id = ${draft.id} AND author_id = ${actorId} AND status = 'draft' RETURNING version`;
        await writeAudit(
          tx,
          {
            type: 'CONCEPT_DIAGRAM_PUBLISHED',
            outcome: 'success',
            actorId,
            details: { chapterId, version: v!.version, role: 'parent' },
          },
          now,
        );
        return { ok: true, value: { version: v!.version, recipients: 0 } };
      }
      // Teacher: the diagram to publish is the draft, or else the latest released version.
      let target = draft?.id ?? null;
      if (draft) {
        const content = await contentOf(tx, draft.id, null);
        const check = checkDiagram(content, { limits, forPublish: true });
        if (!check.ok) return fail('invalid', check.problem);
      } else {
        const [latest] = await tx<Array<{ id: string }>>`
          SELECT d.id FROM chapter_concept_diagrams d JOIN concept_diagram_series s
            ON s.chapter_id = d.chapter_id AND s.author_id = d.author_id AND s.latest_released = d.version
          WHERE d.chapter_id = ${chapterId} AND d.author_id = ${actorId}`;
        target = latest?.id ?? null;
        if (target) {
          const [down] =
            await tx`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${target} AND restored_at IS NULL`;
          if (down) {
            return fail(
              'publish_refused',
              'This version has been taken down by AA Pro and cannot be shared. Start a new version to publish again.',
            );
          }
        }
      }
      if (!target) return fail('no_draft');
      const recipients = (
        await tx<Array<{ s: string }>>`
          SELECT DISTINCT x AS s FROM concept_diagram_teacher_scope(${actorId}::uuid, ${chapterId}::uuid) AS x ORDER BY 1`
      ).map((r) => r.s);
      if (!recipients.length) return fail('no_recipients');
      await tx`SELECT concept_diagram_publish_to_students(${target}, ${actorId}, ${recipients}::uuid[])`;
      const [v] = await tx<
        Array<{ version: number }>
      >`SELECT version FROM chapter_concept_diagrams WHERE id = ${target}`;
      await writeAudit(
        tx,
        {
          type: 'CONCEPT_DIAGRAM_PUBLISHED',
          outcome: 'success',
          actorId,
          details: { chapterId, version: v!.version, role: 'teacher', recipients: recipients.length },
        },
        now,
      );
      // The server-computed recipient set, one audit row per student (internal; never shown to other families).
      for (const s of recipients) {
        await writeAudit(
          tx,
          {
            type: 'CONCEPT_DIAGRAM_PUBLISHED_TO_STUDENT',
            outcome: 'success',
            actorId,
            subjectId: s,
            details: { chapterId, version: v!.version },
          },
          now,
        );
      }
      return { ok: true, value: { version: v!.version, recipients: recipients.length } };
    });
  });
}

/** Defensive copy of client input: only known fields, trimmed strings (null for empty optional text). */
function normalise(input: DiagramContent): DiagramContent | null {
  if (!input || !Array.isArray(input.nodes) || !Array.isArray(input.links)) return null;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const o = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  return {
    nodes: input.nodes.map((n) => ({
      id: s(n?.id),
      parentId: n?.parentId === null ? null : s(n?.parentId),
      position: Number.isInteger(n?.position) ? n.position : -1,
      title: s(n?.title),
      explanation: s(n?.explanation),
      example: o(n?.example),
      source: o(n?.source),
      linkLabel: o(n?.linkLabel),
    })),
    links: input.links.map((l) => ({ id: s(l?.id), from: s(l?.from), to: s(l?.to), label: s(l?.label) })),
    sourceNote: o(input.sourceNote),
  };
}

// ---------------------------------------------------------------- readers (published only)

export interface PublishedDiagram {
  source: 'parent' | 'teacher';
  authorName: string;
  version: number;
  publishedAt: Date;
  content: DiagramContent;
}

export interface ChapterReading {
  chapterId: string;
  chapterTitle: string;
  bookId: string;
  bookTitle: string;
  /** The book owner's current published diagram, if any. */
  parent: PublishedDiagram | null;
  /** Student: the teacher publications current for this student. Teacher: empty. */
  teachers: PublishedDiagram[];
  /** Parent viewer: per child, the teacher publications current for that child. */
  perChild: Array<{ childId: string; childName: string; teachers: PublishedDiagram[] }>;
}

async function readable(sql: Db, diagram: { id: string; source_note: string | null }) {
  const content = await contentOf(sql, diagram.id, diagram.source_note);
  // Validate on read: stored content that fails the shape rules is not shown.
  return checkDiagram(content, { limits: null, forPublish: false }).ok && content.nodes.length >= 2 ? content : null;
}

async function teacherPublicationsFor(sql: Db, studentId: string, chapterId: string): Promise<PublishedDiagram[]> {
  if (!(await publicationsReadable(sql))) return [];
  const rows = await sql<
    Array<{ id: string; source_note: string | null; version: number; published_at: Date; name: string }>
  >`
    SELECT d.id, d.source_note, p.version, p.published_at, a.display_name AS name
    FROM concept_diagram_publications p
    JOIN chapter_concept_diagrams d ON d.id = p.diagram_id AND d.author_role = 'teacher'
    JOIN accounts a ON a.id = p.author_id
    WHERE p.student_id = ${studentId} AND p.chapter_id = ${chapterId} AND p.superseded_at IS NULL
      AND ${notTakenDown(sql)}
    ORDER BY a.display_name, p.author_id`;
  const out: PublishedDiagram[] = [];
  for (const r of rows) {
    const content = await readable(sql, r);
    if (content)
      out.push({ source: 'teacher', authorName: r.name, version: r.version, publishedAt: r.published_at, content });
  }
  return out;
}

/**
 * What a reader may see for one chapter. The book must already be visible to the viewer by the
 * existing book rules (getBookForViewer); `book` is that checked result. Never drafts, never
 * superseded versions, never another student's publication, never another teacher's content to a
 * teacher.
 */
export async function readChapter(
  sql: Sql,
  viewer: { id: string; role: string },
  book: { id: string; title: string; isOwner: boolean; chapters: Array<{ id: string; title: string }> },
  chapterId: string,
): Promise<ChapterReading | null> {
  if (!(await conceptDiagramsReadable(sql))) return null;
  const chapter = book.chapters.find((c) => c.id === chapterId);
  if (!chapter) return null;
  const reading: ChapterReading = {
    chapterId,
    chapterTitle: chapter.title,
    bookId: book.id,
    bookTitle: book.title,
    parent: null,
    teachers: [],
    perChild: [],
  };
  const [p] = await sql<
    Array<{ id: string; source_note: string | null; version: number; published_at: Date; name: string }>
  >`
    SELECT d.id, d.source_note, d.version, d.published_at, a.display_name AS name
    FROM chapter_concept_diagrams d JOIN books b ON b.owner_id = d.author_id JOIN accounts a ON a.id = d.author_id
    WHERE d.chapter_id = ${chapterId} AND b.id = ${book.id} AND d.author_role = 'parent' AND d.status = 'published'
      AND ${notTakenDown(sql)}`;
  if (p) {
    const content = await readable(sql, p);
    if (content)
      reading.parent = {
        source: 'parent',
        authorName: p.name,
        version: p.version,
        publishedAt: p.published_at,
        content,
      };
  }
  if (viewer.role === 'student') {
    reading.teachers = await teacherPublicationsFor(sql, viewer.id, chapterId);
  } else if (viewer.role === 'parent') {
    // PO decision 4 (15 Nov 2026): a guardian who is not the book's owner reads here only what the
    // teachers published for their own child. The owner's own diagram is the owner's (and their
    // children's and teachers') to read; it is not shown to another guardian as "your diagram".
    if (!book.isOwner) reading.parent = null;
    // Only this parent's own children who were given the book; per child, read-only.
    const kids = await sql<Array<{ id: string; name: string }>>`
      SELECT a.id, a.display_name AS name FROM guardian_links g
      JOIN book_children k ON k.student_id = g.student_id AND k.book_id = ${book.id}
      JOIN accounts a ON a.id = g.student_id
      WHERE g.parent_id = ${viewer.id} AND g.status = 'active' ORDER BY a.display_name, a.id`;
    for (const k of kids) {
      const teachers = await teacherPublicationsFor(sql, k.id, chapterId);
      if (teachers.length) reading.perChild.push({ childId: k.id, childName: k.name, teachers });
    }
  } else if (viewer.role === 'teacher') {
    // A teacher reads the parent's published diagram only while in scope for the chapter; never
    // another teacher's content (their own lives in the authoring view).
    const [scope] =
      await sql`SELECT 1 FROM concept_diagram_teacher_scope(${viewer.id}::uuid, ${chapterId}::uuid) LIMIT 1`;
    if (!scope) reading.parent = null;
  } else {
    return null;
  }
  return reading;
}

/** Which chapters of a visible book have something published this viewer may read (library hint). */
export async function chaptersWithDiagrams(
  sql: Sql,
  viewer: { id: string; role: string },
  book: { id: string; isOwner: boolean; chapters: Array<{ id: string; title: string }> },
): Promise<string[]> {
  if (!(await conceptDiagramsReadable(sql))) return [];
  const out: string[] = [];
  for (const c of book.chapters) {
    const r = await readChapter(sql, viewer, { ...book, title: '' }, c.id);
    if (r && (r.parent || r.teachers.length || r.perChild.length)) out.push(c.id);
  }
  return out;
}

/** The chapters a teacher may author now, across the books of their linked students. */
export async function teacherAuthorableChapters(
  sql: Sql,
  teacherId: string,
): Promise<
  Array<{
    chapterId: string;
    chapterTitle: string;
    chapterNumber: number;
    bookTitle: string;
    subject: string;
    students: number;
  }>
> {
  if (!UUID.test(teacherId) || !(await conceptDiagramsSchemaReady(sql))) return [];
  return sql`
    SELECT c.id AS "chapterId", c.title AS "chapterTitle", c.number AS "chapterNumber", b.title AS "bookTitle", b.subject,
           (SELECT count(*)::int FROM concept_diagram_teacher_scope(${teacherId}::uuid, c.id)) AS students
    FROM book_chapters c JOIN books b ON b.id = c.book_id
    WHERE c.archived_at IS NULL AND c.complete AND b.status = 'published' AND b.archived_at IS NULL
      AND EXISTS (SELECT 1 FROM concept_diagram_teacher_scope(${teacherId}::uuid, c.id))
    ORDER BY b.title, b.id, c.number`;
}

/**
 * RD-1 Teacher dashboard shortcut (PO approval 15 Nov 2026): the fourth row of the "This week"
 * panel. Shown under exactly the sidebar item's conditions (conceptDiagramsOffered; the caller
 * never asks in the sample-data mode) and only when the count is above zero.
 *
 * The count is the number of chapters on the teacher's own /teacher/diagrams list: the same
 * function, so the two can never disagree. A chapter counts only while the teacher is active and
 * approved and has at least one active student link, in the book's subject, to an active student
 * who was given the published, unarchived book, and the chapter is complete and not archived
 * (concept_diagram_teacher_scope). The wording is "available": the count says nothing about
 * whether the teacher already has a diagram for a chapter.
 */
export async function teacherDiagramsSummaryRow(
  sql: Sql,
  teacherId: string,
  nowMs = Date.now(),
): Promise<{ label: string; value: string; href: string; arrow: true } | null> {
  if (!UUID.test(teacherId) || !(await conceptDiagramsOffered(sql, nowMs))) return null;
  const count = (await teacherAuthorableChapters(sql, teacherId)).length;
  if (count === 0) return null;
  return {
    label: 'Concept diagrams',
    value: `${count} ${count === 1 ? 'chapter' : 'chapters'} available`,
    href: '/teacher/diagrams',
    arrow: true,
  };
}

// ---------------------------------------------------------------- parent overview (lists only)

export interface ParentOwnDiagramRow {
  bookId: string;
  bookTitle: string;
  subject: string;
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  /** False while the chapter's upload is unfinished: a draft may be kept, publishing waits. */
  chapterComplete: boolean;
  /** The parent's open draft, if any: its version and when it was started (not when last saved). */
  draft: { version: number; startedAt: Date } | null;
  /** The parent's current published version, if any. */
  published: { version: number; publishedAt: Date; takenDown: boolean } | null;
}

/**
 * RD-1 parent overview, section A: every chapter the parent may write a concept diagram for (the
 * same rule as authorChapter: their own book, not archived, chapter not archived; an incomplete
 * chapter is allowed for a draft), with the state of the parent's OWN series only. A list: no
 * diagram content, no ids of diagrams, nothing of any other author.
 *
 * The schema records when a draft was started and when a version was published; it does not
 * record when a draft was last saved, so no "last updated" value exists or is derived.
 */
export async function parentOwnDiagramOverview(sql: Sql, parentId: string): Promise<ParentOwnDiagramRow[] | null> {
  if (!UUID.test(parentId) || !(await conceptDiagramsSchemaReady(sql))) return null;
  if ((await actorRole(sql, parentId)) !== 'parent') return null;
  const rows = await sql<
    Array<{
      book_id: string;
      book_title: string;
      subject: string;
      chapter_id: string;
      number: number;
      title: string;
      complete: boolean;
      draft_version: number | null;
      draft_started: Date | null;
      pub_version: number | null;
      pub_at: Date | null;
      down: boolean | null;
    }>
  >`
    SELECT b.id AS book_id, b.title AS book_title, b.subject, c.id AS chapter_id, c.number, c.title, c.complete,
           dr.version AS draft_version, dr.created_at AS draft_started,
           pu.version AS pub_version, pu.published_at AS pub_at,
           EXISTS (SELECT 1 FROM concept_diagram_takedowns t WHERE t.diagram_id = pu.id AND t.restored_at IS NULL) AS down
    FROM books b
    JOIN book_chapters c ON c.book_id = b.id AND c.archived_at IS NULL
    LEFT JOIN chapter_concept_diagrams dr
      ON dr.chapter_id = c.id AND dr.author_id = b.owner_id AND dr.author_role = 'parent' AND dr.status = 'draft'
    LEFT JOIN chapter_concept_diagrams pu
      ON pu.chapter_id = c.id AND pu.author_id = b.owner_id AND pu.author_role = 'parent' AND pu.status = 'published'
    WHERE b.owner_id = ${parentId} AND b.archived_at IS NULL
    ORDER BY b.title, b.id, c.number, c.id`;
  return rows.map((r) => ({
    bookId: r.book_id,
    bookTitle: r.book_title,
    subject: r.subject,
    chapterId: r.chapter_id,
    chapterNumber: r.number,
    chapterTitle: r.title,
    chapterComplete: r.complete,
    draft: r.draft_version !== null ? { version: r.draft_version, startedAt: r.draft_started! } : null,
    published:
      r.pub_version !== null ? { version: r.pub_version, publishedAt: r.pub_at!, takenDown: r.down === true } : null,
  }));
}

export interface ParentTeacherPublicationRow {
  /** For grouping and React keys only; the page never prints it. */
  childKey: string;
  childName: string;
  subject: string;
  bookId: string;
  bookTitle: string;
  /** Whether the viewing parent owns the book (otherwise it is another guardian's book). */
  ownBook: boolean;
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  teacherName: string;
  version: number;
  publishedAt: Date;
}

/**
 * RD-1 parent overview, section B: the teacher publications CURRENT for each child this parent is
 * an active guardian of, read-only. The rule is the reader's (readChapter for a parent), applied
 * across books: the child was given the book; the book is the parent's own or published; nothing
 * archived; the publication is not superseded and not under takedown; the stored content is valid.
 * A book owned by the child's other guardian is included (PO decision 4, 15 Nov 2026).
 * Never a draft (drafts have no publication row), never another child, never another family.
 */
export async function parentTeacherPublications(
  sql: Sql,
  parentId: string,
): Promise<ParentTeacherPublicationRow[] | null> {
  if (!UUID.test(parentId) || !(await conceptDiagramsReadable(sql)) || !(await publicationsReadable(sql))) return null;
  if ((await actorRole(sql, parentId)) !== 'parent') return null;
  const rows = await sql<
    Array<{
      id: string;
      source_note: string | null;
      child_id: string;
      child_name: string;
      subject: string;
      book_id: string;
      book_title: string;
      own: boolean;
      chapter_id: string;
      number: number;
      title: string;
      teacher: string;
      version: number;
      published_at: Date;
    }>
  >`
    SELECT d.id, d.source_note, k.id AS child_id, k.display_name AS child_name, b.subject, b.id AS book_id,
           b.title AS book_title, (b.owner_id = ${parentId}) AS own, c.id AS chapter_id, c.number, c.title,
           a.display_name AS teacher, p.version, p.published_at
    FROM guardian_links g
    JOIN accounts k ON k.id = g.student_id
    JOIN concept_diagram_publications p ON p.student_id = g.student_id AND p.superseded_at IS NULL
    JOIN chapter_concept_diagrams d ON d.id = p.diagram_id AND d.author_role = 'teacher'
    JOIN book_chapters c ON c.id = p.chapter_id AND c.archived_at IS NULL AND c.complete
    JOIN books b ON b.id = c.book_id AND b.archived_at IS NULL
    JOIN book_children bc ON bc.book_id = b.id AND bc.student_id = g.student_id
    JOIN accounts a ON a.id = p.author_id
    WHERE g.parent_id = ${parentId} AND g.status = 'active'
      AND (b.owner_id = ${parentId} OR b.status = 'published')
      AND ${notTakenDown(sql)}
    ORDER BY k.display_name, k.id, b.subject, b.title, b.id, c.number, a.display_name, p.author_id`;
  const out: ParentTeacherPublicationRow[] = [];
  for (const r of rows) {
    if (!(await readable(sql, r))) continue; // the reader would not show it either
    out.push({
      childKey: r.child_id,
      childName: r.child_name,
      subject: r.subject,
      bookId: r.book_id,
      bookTitle: r.book_title,
      ownBook: r.own,
      chapterId: r.chapter_id,
      chapterNumber: r.number,
      chapterTitle: r.title,
      teacherName: r.teacher,
      version: r.version,
      publishedAt: r.published_at,
    });
  }
  return out;
}
