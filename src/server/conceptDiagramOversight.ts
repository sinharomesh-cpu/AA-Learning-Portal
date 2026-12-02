import 'server-only';
import { writeAudit } from './auth/audit';
import { conceptDiagramSchemaMatches } from './conceptDiagramSchema';
import { contentOf } from './conceptDiagrams';
import type { Db, Sql } from './db/client';
import type { DiagramContent } from '@/lib/conceptDiagram';

/**
 * RD-1 Admin and Super Admin oversight of concept diagrams, and controlled takedown
 * (PO direction 14 Nov 2026: Q4a permission-controlled, Q4b no drafts, Q4c reasoned, audited,
 * reversible takedown that preserves history).
 *
 * - Who: the active Super Admin, or an active Admin holding the explicit 'content_oversight'
 *   permission. Being an Admin is not enough. The same rule is enforced again by the database
 *   (concept_diagram_oversight_actor) when a takedown or restoration is written.
 * - What they can read: released versions only (published or superseded). Never a draft.
 * - What they can do: take a released version down, with a reason; restore it, with a reason.
 *   Nothing else: there is no edit, no delete, no publish. A takedown deletes nothing; the version,
 *   its publications and every earlier takedown stay as rows.
 * - Effect: while a version has an active takedown no reader sees it (conceptDiagrams.ts readers),
 *   and it cannot be shared with further students.
 * - Audit policy (PO direction 14 Nov 2026, 23:08 IST): EVERY submitted attempt ends in exactly one
 *   audit row of the action's event type. The audit log has three outcomes, used like this:
 *     success  the change was made. Written INSIDE the business transaction, so a change without
 *              its audit row, or an audit row without its change, cannot exist.
 *     denied   the actor may not do this at all (not signed in, wrong role, security check not
 *              finished, no oversight permission, schema not installed). details.result says which.
 *     failure  the actor may, but this attempt was refused or failed: details.result is one of
 *              'reason' (missing or wrong length), 'not_found' (no such released version: unknown
 *              id, malformed id, or a draft), 'already_down', 'not_down', or 'error' (the database
 *              rejected the transaction; the error is then re-thrown).
 *   denied and failure rows are written on the pool connection AFTER the business transaction has
 *   ended, never inside it, so a rolled-back or rejected transaction cannot take them with it.
 *   The reason text is kept on the takedown row, never in the audit details (short by design).
 */

export const OVERSIGHT_PERMISSION = 'content_oversight';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REASON_MIN = 10;
export const REASON_MAX = 500;

/** The active Super Admin, or an active Admin holding the oversight permission. */
export async function mayOversee(sql: Db, actorId: string): Promise<boolean> {
  if (!UUID.test(actorId)) return false;
  const [a] = await sql<Array<{ ok: boolean }>>`
    SELECT true AS ok FROM accounts a
    WHERE a.id = ${actorId} AND a.status = 'active'
      AND (a.role = 'superadmin'
           OR (a.role = 'admin' AND EXISTS (SELECT 1 FROM admin_permissions p
                                            WHERE p.account_id = a.id AND ${OVERSIGHT_PERMISSION} = ANY (p.permissions))))`;
  return a?.ok === true;
}

/** Whether the database can store the oversight permission at all (its candidate SQL is installed). */
export async function oversightPermissionInstalled(sql: Db): Promise<boolean> {
  const [r] = await sql<Array<{ def: string }>>`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.admin_permissions'::regclass AND conname = 'admin_permissions_permissions_check'`;
  return Boolean(r?.def.includes(`'${OVERSIGHT_PERMISSION}'`));
}

type Details = Record<string, string | number>;
export type OversightEvent =
  | 'CONCEPT_DIAGRAM_ADMIN_LIST'
  | 'CONCEPT_DIAGRAM_ADMIN_READ'
  | 'CONCEPT_DIAGRAM_TAKEN_DOWN'
  | 'CONCEPT_DIAGRAM_RESTORED';
export type DeniedResult = 'signed_out' | 'role' | 'security_check' | 'permission';
export type FailureResult = 'reason' | 'not_found' | 'already_down' | 'not_down' | 'error';

/**
 * One audit row for an attempt that changed nothing. Always on the pool connection (its own
 * statement, committed at once): never pass a transaction here.
 */
export async function auditOversightRefusal(
  sql: Sql,
  type: OversightEvent,
  actorId: string | null,
  result: DeniedResult | FailureResult,
  details: Details = {},
  now = new Date(),
): Promise<void> {
  const denied = result === 'signed_out' || result === 'role' || result === 'security_check' || result === 'permission';
  await writeAudit(
    sql,
    {
      type,
      outcome: denied ? 'denied' : 'failure',
      actorId: actorId && UUID.test(actorId) ? actorId : null,
      details: { ...details, result },
    },
    now,
  );
}

async function gate(sql: Sql, actorId: string, type: OversightEvent, details: Details, now: Date) {
  const ok = (await mayOversee(sql, actorId)) && (await conceptDiagramSchemaMatches(sql));
  if (!ok) await auditOversightRefusal(sql, type, actorId, 'permission', details, now);
  return ok;
}

export interface OversightChapter {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  bookTitle: string;
  subject: string;
  ownerName: string;
  released: number;
  takenDown: number;
}

/** Chapters that have at least one released version. Audited. */
export async function listOversightChapters(
  sql: Sql,
  actorId: string,
  now = new Date(),
): Promise<OversightChapter[] | null> {
  if (!(await gate(sql, actorId, 'CONCEPT_DIAGRAM_ADMIN_LIST', {}, now))) return null;
  const rows = await sql<OversightChapter[]>`
    SELECT c.id AS "chapterId", c.number AS "chapterNumber", c.title AS "chapterTitle", b.title AS "bookTitle", b.subject,
           o.display_name AS "ownerName",
           count(d.id)::int AS released,
           count(d.id) FILTER (WHERE EXISTS (SELECT 1 FROM concept_diagram_takedowns t
                                             WHERE t.diagram_id = d.id AND t.restored_at IS NULL))::int AS "takenDown"
    FROM chapter_concept_diagrams d
    JOIN book_chapters c ON c.id = d.chapter_id JOIN books b ON b.id = c.book_id JOIN accounts o ON o.id = b.owner_id
    WHERE d.status IN ('published', 'superseded')
    GROUP BY c.id, b.id, o.id ORDER BY b.title, b.id, c.number LIMIT 500`;
  await writeAudit(
    sql,
    { type: 'CONCEPT_DIAGRAM_ADMIN_LIST', outcome: 'success', actorId, details: { chapters: rows.length } },
    now,
  );
  return rows;
}

export interface OversightVersion {
  diagramId: string;
  authorRole: 'parent' | 'teacher';
  authorName: string;
  version: number;
  status: 'published' | 'superseded';
  publishedAt: Date;
  /** Teacher versions: how many students currently have this version. */
  currentStudents: number;
  content: DiagramContent;
  /** The active takedown, if any. */
  takedown: { by: string; at: Date; reason: string } | null;
  /** Earlier takedowns of this version that were restored (kept as history). */
  history: Array<{ by: string; at: Date; reason: string; restoredBy: string; restoredAt: Date; restoreReason: string }>;
}

export interface OversightChapterView {
  chapterTitle: string;
  chapterNumber: number;
  bookTitle: string;
  versions: OversightVersion[];
}

/** The released versions of one chapter, every author, newest first. Never a draft. Audited. */
export async function readOversightChapter(
  sql: Sql,
  actorId: string,
  chapterId: string,
  now = new Date(),
): Promise<OversightChapterView | null> {
  const details = { chapterId: UUID.test(chapterId) ? chapterId : 'invalid' };
  if (!(await gate(sql, actorId, 'CONCEPT_DIAGRAM_ADMIN_READ', details, now))) return null;
  const [c] = UUID.test(chapterId)
    ? await sql<Array<{ title: string; number: number; book: string }>>`
        SELECT c.title, c.number, b.title AS book FROM book_chapters c JOIN books b ON b.id = c.book_id WHERE c.id = ${chapterId}`
    : [];
  if (!c) {
    await auditOversightRefusal(sql, 'CONCEPT_DIAGRAM_ADMIN_READ', actorId, 'not_found', details, now);
    return null;
  }
  const rows = await sql<
    Array<{
      id: string;
      author_role: 'parent' | 'teacher';
      name: string;
      version: number;
      status: 'published' | 'superseded';
      published_at: Date;
      source_note: string | null;
      current: number;
    }>
  >`
    SELECT d.id, d.author_role, a.display_name AS name, d.version, d.status, d.published_at, d.source_note,
           (SELECT count(*)::int FROM concept_diagram_publications p WHERE p.diagram_id = d.id AND p.superseded_at IS NULL) AS current
    FROM chapter_concept_diagrams d JOIN accounts a ON a.id = d.author_id
    WHERE d.chapter_id = ${chapterId} AND d.status IN ('published', 'superseded')
    ORDER BY d.author_role, a.display_name, d.author_id, d.version DESC`;
  const downs = await sql<
    Array<{
      diagram_id: string;
      by: string;
      at: Date;
      reason: string;
      restored_by: string | null;
      restored_at: Date | null;
      restore_reason: string | null;
    }>
  >`
    SELECT t.diagram_id, x.display_name AS by, t.taken_down_at AS at, t.reason,
           y.display_name AS restored_by, t.restored_at, t.restore_reason
    FROM concept_diagram_takedowns t JOIN chapter_concept_diagrams d ON d.id = t.diagram_id
    JOIN accounts x ON x.id = t.taken_down_by LEFT JOIN accounts y ON y.id = t.restored_by
    WHERE d.chapter_id = ${chapterId} ORDER BY t.taken_down_at DESC, t.id`;
  const versions: OversightVersion[] = [];
  for (const r of rows) {
    const mine = downs.filter((t) => t.diagram_id === r.id);
    const active = mine.find((t) => t.restored_at === null);
    versions.push({
      diagramId: r.id,
      authorRole: r.author_role,
      authorName: r.name,
      version: r.version,
      status: r.status,
      publishedAt: r.published_at,
      currentStudents: r.current,
      content: await contentOf(sql, r.id, r.source_note),
      takedown: active ? { by: active.by, at: active.at, reason: active.reason } : null,
      history: mine
        .filter((t) => t.restored_at !== null)
        .map((t) => ({
          by: t.by,
          at: t.at,
          reason: t.reason,
          restoredBy: t.restored_by!,
          restoredAt: t.restored_at!,
          restoreReason: t.restore_reason!,
        })),
    });
  }
  await writeAudit(
    sql,
    {
      type: 'CONCEPT_DIAGRAM_ADMIN_READ',
      outcome: 'success',
      actorId,
      details: { chapterId, versions: versions.length },
    },
    now,
  );
  return { chapterTitle: c.title, chapterNumber: c.number, bookTitle: c.book, versions };
}

export type OversightResult =
  { ok: true } | { ok: false; reason: 'denied' | 'not_found' | 'reason' | 'already_down' | 'not_down' };

const cleanReason = (r: unknown): string | null => {
  const t = typeof r === 'string' ? r.normalize('NFC').trim().replace(/\s+/g, ' ') : '';
  return t.length >= REASON_MIN && t.length <= REASON_MAX ? t : null;
};

/**
 * Takes one released version out of every reader's view. Requires a reason. Deletes nothing.
 * The author is not told the reason here; they see that the version is under takedown.
 */
/**
 * Runs one takedown or restoration attempt so that it always ends in exactly one audit row: the
 * success row inside the transaction (written by `change`), or a failure row written here, on the
 * pool connection, after the transaction has ended or been rejected.
 */
async function attempt(
  sql: Sql,
  type: 'CONCEPT_DIAGRAM_TAKEN_DOWN' | 'CONCEPT_DIAGRAM_RESTORED',
  actorId: string,
  diagramId: string,
  reason: unknown,
  now: Date,
  change: (tx: Db, text: string) => Promise<OversightResult>,
): Promise<OversightResult> {
  const details: Details = { diagramId: UUID.test(diagramId) ? diagramId : 'invalid' };
  if (!(await gate(sql, actorId, type, details, now))) return { ok: false, reason: 'denied' };
  const text = cleanReason(reason);
  let result: OversightResult;
  if (!UUID.test(diagramId)) result = { ok: false, reason: 'not_found' };
  else if (!text) result = { ok: false, reason: 'reason' };
  else {
    try {
      result = await sql.begin((tx) => change(tx, text));
    } catch (e) {
      // The database rejected the transaction (nothing was changed). The attempt is still recorded.
      await auditOversightRefusal(sql, type, actorId, 'error', details, now);
      throw e;
    }
  }
  if (!result.ok && result.reason !== 'denied') {
    const length = typeof reason === 'string' ? Math.min(reason.length, 100000) : 0;
    await auditOversightRefusal(
      sql,
      type,
      actorId,
      result.reason,
      result.reason === 'reason' ? { ...details, reasonLength: length } : details,
      now,
    );
  }
  return result;
}

/**
 * Takes one released version out of every reader's view. Requires a reason. Deletes nothing.
 * Version-level: it applies to the version itself, so to every student and adult who could read
 * it, not to one student. The author is not told the reason here; they see that the version is
 * under takedown.
 */
export async function takeDownDiagram(
  sql: Sql,
  actorId: string,
  diagramId: string,
  reason: unknown,
  now = new Date(),
): Promise<OversightResult> {
  return attempt(sql, 'CONCEPT_DIAGRAM_TAKEN_DOWN', actorId, diagramId, reason, now, async (tx, text) => {
    const [d] = await tx<
      Array<{ chapter_id: string; author_id: string; author_role: string; version: number; status: string }>
    >`
      SELECT chapter_id, author_id, author_role, version, status FROM chapter_concept_diagrams WHERE id = ${diagramId} FOR UPDATE`;
    if (!d || d.status === 'draft') return { ok: false, reason: 'not_found' }; // drafts are never visible to oversight
    const [active] =
      await tx`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${diagramId} AND restored_at IS NULL`;
    if (active) return { ok: false, reason: 'already_down' };
    const [t] = await tx<Array<{ id: string }>>`
      INSERT INTO concept_diagram_takedowns (diagram_id, taken_down_by, reason) VALUES (${diagramId}, ${actorId}, ${text})
      RETURNING id`;
    await writeAudit(
      tx,
      {
        type: 'CONCEPT_DIAGRAM_TAKEN_DOWN',
        outcome: 'success',
        actorId,
        subjectId: d.author_id,
        details: { diagramId, chapterId: d.chapter_id, version: d.version, role: d.author_role, takedownId: t!.id },
      },
      now,
    );
    return { ok: true };
  });
}

/**
 * Restores a version that is under takedown. Requires a reason. The takedown row is kept and
 * completed; nothing else is written: no diagram, publication or series row is created or changed,
 * so the same version, with its original publication history, is readable again.
 */
export async function restoreDiagram(
  sql: Sql,
  actorId: string,
  diagramId: string,
  reason: unknown,
  now = new Date(),
): Promise<OversightResult> {
  return attempt(sql, 'CONCEPT_DIAGRAM_RESTORED', actorId, diagramId, reason, now, async (tx, text) => {
    const [d] = await tx<
      Array<{ chapter_id: string; author_id: string; author_role: string; version: number; status: string }>
    >`
      SELECT chapter_id, author_id, author_role, version, status FROM chapter_concept_diagrams WHERE id = ${diagramId} FOR UPDATE`;
    if (!d || d.status === 'draft') return { ok: false, reason: 'not_found' };
    const [t] = await tx<Array<{ id: string }>>`
      UPDATE concept_diagram_takedowns SET restored_by = ${actorId}, restore_reason = ${text}, restored_at = ${now}
      WHERE diagram_id = ${diagramId} AND restored_at IS NULL RETURNING id`;
    if (!t) return { ok: false, reason: 'not_down' };
    await writeAudit(
      tx,
      {
        type: 'CONCEPT_DIAGRAM_RESTORED',
        outcome: 'success',
        actorId,
        subjectId: d.author_id,
        details: { diagramId, chapterId: d.chapter_id, version: d.version, role: d.author_role, takedownId: t.id },
      },
      now,
    );
    return { ok: true };
  });
}
