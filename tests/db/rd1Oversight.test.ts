import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listOversightChapters,
  mayOversee,
  oversightPermissionInstalled,
  readOversightChapter,
  auditOversightRefusal,
  restoreDiagram,
  takeDownDiagram,
} from '@/server/conceptDiagramOversight';
import { getAuthorView, publish, readChapter, saveDraft, startDraft } from '@/server/conceptDiagrams';
import { conceptDiagramsReadable } from '@/server/conceptDiagrams';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { freshDatabase, type Pg } from './concurrency';
import { activeLink, createAdult, createChild } from './helpers';
import { RD1_DUAL_AUTHOR_SQL, RD1_OVERSIGHT_ROLLBACK_SQL, RD1_OVERSIGHT_SQL } from './rd1Sql';

/**
 * RD-1 Admin / Super Admin oversight and controlled takedown (PO direction 14 Nov 2026, Q4a-Q4c),
 * candidate v8 plus the oversight-permission candidate. Synthetic data; throw-away database.
 * Covers: authorised access, unauthorised access, audit events, the effect on every reader,
 * restoration, preserved history, and the database's own refusals.
 */
const FILES = [...RD1_DUAL_AUTHOR_SQL, ...RD1_OVERSIGHT_SQL];

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  if (!RD1_DUAL_AUTHOR_SQL.length) return;
  db = await freshDatabase('rd1over', FILES);
  sql = db.sql;
});
afterAll(async () => db?.drop());

const content = (title: string): DiagramContent => ({
  nodes: [
    {
      id: 'centre',
      parentId: null,
      position: 0,
      title,
      explanation: 'About.',
      example: null,
      source: null,
      linkLabel: null,
    },
    {
      id: 'n1',
      parentId: 'centre',
      position: 0,
      title: 'Idea',
      explanation: 'A sample.',
      example: null,
      source: null,
      linkLabel: null,
    },
  ],
  links: [],
  sourceNote: null,
});
const REASON = 'Contains a mistake that could mislead a child (sample reason).';
const RESTORE = 'Reviewed with the author; the content is acceptable (sample).';

let superadmin = '';
async function admin(permissions: string[]) {
  const a = await createAdult(sql, 'admin');
  superadmin ||= await createAdult(sql, 'superadmin');
  await sql`INSERT INTO admin_permissions (account_id, permissions, granted_by) VALUES (${a}, ${permissions}, ${superadmin})`;
  return a;
}

/** Parent with children a and b; teacher A (a, b); parent v1 published, teacher v1 published to both; a teacher draft v2. */
async function world() {
  superadmin ||= await createAdult(sql, 'superadmin');
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  for (const k of [a, b]) await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const [bk] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${parent}, 'Sample science book', 'science', 'chapter_files') RETURNING id`;
  const [c] = await sql<{ id: string }[]>`
    INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 1, 'Plants (sample)') RETURNING id`;
  await sql`INSERT INTO book_children (book_id, student_id) VALUES (${bk!.id}, ${a}), (${bk!.id}, ${b})`;
  await sql`UPDATE books SET status = 'published' WHERE id = ${bk!.id}`;
  const t = await createAdult(sql, 'teacher');
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${t}, 'self_registered', 'approved', ${['science']}, ${[5]}, ${superadmin}, now())`;
  await activeLink(sql, { teacher: t, child: a, parent, subjects: ['science'] });
  const ch = c!.id;
  await startDraft(sql, parent, ch);
  await saveDraft(sql, parent, ch, content('Parent v1'));
  await publish(sql, parent, ch);
  await startDraft(sql, t, ch);
  await saveDraft(sql, t, ch, content('Teacher v1'));
  await publish(sql, t, ch); // to a only
  const id = async (author: string, version: number) =>
    (
      await sql<
        { id: string }[]
      >`SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${ch} AND author_id = ${author} AND version = ${version}`
    )[0]!.id;
  const view = {
    id: bk!.id,
    title: 'Sample science book',
    isOwner: false,
    chapters: [{ id: ch, title: 'Plants (sample)' }],
  };
  return { parent, a, b, t, book: bk!.id, ch, view, parentV1: await id(parent, 1), teacherV1: await id(t, 1), id };
}
const audits = async (type: string, actor: string) =>
  (
    await sql`SELECT outcome FROM audit_events WHERE event_type = ${type} AND actor_id = ${actor} ORDER BY occurred_at, id`
  ).map((r) => r.outcome as string);

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 oversight: who may', () => {
  it('the permission candidate is installed; the Super Admin and an Admin WITH the permission may; no one else', async () => {
    expect(await oversightPermissionInstalled(sql)).toBe(true);
    const w = await world();
    const withPerm = await admin(['content_oversight']);
    const without = await admin(['accounts', 'teacher_approvals', 'audit_log']);
    expect(await mayOversee(sql, superadmin)).toBe(true);
    expect(await mayOversee(sql, withPerm)).toBe(true);
    for (const id of [without, w.parent, w.t, w.a, 'not-a-uuid']) expect(await mayOversee(sql, id), id).toBe(false);
    await sql`UPDATE accounts SET status = 'deactivated' WHERE id = ${withPerm}`;
    expect(await mayOversee(sql, withPerm)).toBe(false); // a turned-off Admin loses it at once
  });

  it('an Admin without the permission, a parent, a teacher and a student are refused every function, and each refusal is audited', async () => {
    const w = await world();
    const without = await admin(['accounts', 'audit_log']);
    for (const who of [without, w.parent, w.t, w.a]) {
      expect(await listOversightChapters(sql, who)).toBeNull();
      expect(await readOversightChapter(sql, who, w.ch)).toBeNull();
      expect(await takeDownDiagram(sql, who, w.teacherV1, REASON)).toEqual({ ok: false, reason: 'denied' });
      expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: false, reason: 'denied' });
      for (const type of [
        'CONCEPT_DIAGRAM_ADMIN_LIST',
        'CONCEPT_DIAGRAM_ADMIN_READ',
        'CONCEPT_DIAGRAM_TAKEN_DOWN',
        'CONCEPT_DIAGRAM_RESTORED',
      ]) {
        expect(await audits(type, who), `${type}`).toEqual(['denied']);
      }
    }
    expect((await sql`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${w.teacherV1}`).length).toBe(0);
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 oversight: reading (audited, released versions only)', () => {
  it('the list and the chapter view show released versions of every author and never a draft', async () => {
    const w = await world();
    await startDraft(sql, w.t, w.ch);
    await saveDraft(sql, w.t, w.ch, content('TEACHER DRAFT, PRIVATE'));
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('PARENT DRAFT, PRIVATE'));
    const who = await admin(['content_oversight']);
    const list = await listOversightChapters(sql, who);
    expect(list!.find((c) => c.chapterId === w.ch)).toMatchObject({
      released: 2,
      takenDown: 0,
      chapterTitle: 'Plants (sample)',
    });
    const view = await readOversightChapter(sql, who, w.ch);
    expect(view!.versions.map((v) => [v.authorRole, v.version, v.status, v.currentStudents])).toEqual([
      ['parent', 1, 'published', 0],
      ['teacher', 1, 'published', 1],
    ]);
    expect(JSON.stringify(view)).not.toContain('PRIVATE');
    expect(await audits('CONCEPT_DIAGRAM_ADMIN_LIST', who)).toEqual(['success']);
    expect(await audits('CONCEPT_DIAGRAM_ADMIN_READ', who)).toEqual(['success']);
    // A draft cannot be taken down even by its id: oversight never reaches drafts.
    const draft = await w.id(w.t, 2);
    expect(await takeDownDiagram(sql, who, draft, REASON)).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 takedown and restoration', () => {
  it('a reason is required (10 to 500 characters); without one nothing changes', async () => {
    const w = await world();
    for (const bad of [undefined, '', 'too short', 'x'.repeat(501), 42]) {
      expect(await takeDownDiagram(sql, superadmin, w.teacherV1, bad)).toEqual({ ok: false, reason: 'reason' });
    }
    expect((await sql`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${w.teacherV1}`).length).toBe(0);
  });

  it("a TEACHER version under takedown is hidden from the student and from the parent's per-child view; restoring brings it back; nothing is deleted", async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    const student = async () => (await readChapter(sql, { id: w.a, role: 'student' }, w.view, w.ch))!;
    const parent = async () =>
      (await readChapter(sql, { id: w.parent, role: 'parent' }, { ...w.view, isOwner: true }, w.ch))!;
    const counts = async () =>
      (
        await sql<{ s: string }[]>`SELECT concat_ws(',',
          (SELECT count(*) FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch}),
          (SELECT count(*) FROM concept_diagram_publications WHERE chapter_id = ${w.ch}),
          (SELECT count(*) FROM concept_nodes n JOIN chapter_concept_diagrams d ON d.id = n.diagram_id WHERE d.chapter_id = ${w.ch})) AS s`
      )[0]!.s;
    const before = await counts();
    expect((await student()).teachers.map((t) => t.version)).toEqual([1]);
    expect((await parent()).perChild.length).toBe(1);

    expect(await takeDownDiagram(sql, who, w.teacherV1, REASON)).toEqual({ ok: true });
    expect((await student()).teachers).toEqual([]);
    expect((await student()).parent?.version).toBe(1); // the parent's own diagram is unaffected
    expect((await parent()).perChild).toEqual([]);
    expect(await counts()).toBe(before); // the version, its publication and its concepts are all still there
    expect(await takeDownDiagram(sql, who, w.teacherV1, REASON)).toEqual({ ok: false, reason: 'already_down' });

    // The author is told it is down, and cannot share that version with anyone else.
    const av = await getAuthorView(sql, w.t, w.ch);
    expect(av.ok && av.value.published?.takenDown).toBe(true);
    await activeLink(sql, { teacher: w.t, child: w.b, parent: w.parent, subjects: ['science'] });
    expect(await publish(sql, w.t, w.ch)).toMatchObject({ ok: false, error: 'publish_refused' });
    await expect(
      sql`SELECT concept_diagram_publish_to_students(${w.teacherV1}, ${w.t}, ${[w.b]}::uuid[])`,
    ).rejects.toMatchObject({ code: '23514' }); // the database refuses too
    expect((await sql`SELECT 1 FROM concept_diagram_publications WHERE student_id = ${w.b}`).length).toBe(0);

    expect(await restoreDiagram(sql, who, w.teacherV1, 'short')).toEqual({ ok: false, reason: 'reason' });
    expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: true });
    expect((await student()).teachers.map((t) => t.version)).toEqual([1]);
    expect((await parent()).perChild.length).toBe(1);
    expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: false, reason: 'not_down' });
    expect(await counts()).toBe(before);

    // History: the restored takedown is kept, and a second takedown is a second row.
    expect(await takeDownDiagram(sql, superadmin, w.teacherV1, REASON)).toEqual({ ok: true });
    const view = await readOversightChapter(sql, who, w.ch);
    const v = view!.versions.find((x) => x.diagramId === w.teacherV1)!;
    expect(v.takedown).toMatchObject({ reason: REASON });
    expect(v.history).toHaveLength(1);
    expect(v.history[0]).toMatchObject({ reason: REASON, restoreReason: RESTORE });
    expect(
      (await sql`SELECT count(*)::int AS n FROM concept_diagram_takedowns WHERE diagram_id = ${w.teacherV1}`)[0]!.n,
    ).toBe(2);
    // Every attempt has its own audit row, in order: the takedown, then the refused second one;
    // the restore refused for its reason, the restore, then the refused second one.
    expect(await audits('CONCEPT_DIAGRAM_TAKEN_DOWN', who)).toEqual(['success', 'failure']);
    expect(await audits('CONCEPT_DIAGRAM_RESTORED', who)).toEqual(['failure', 'success', 'failure']);
    expect(await audits('CONCEPT_DIAGRAM_TAKEN_DOWN', superadmin)).toContain('success');
    const [a] =
      await sql`SELECT subject_id, details FROM audit_events WHERE event_type = 'CONCEPT_DIAGRAM_TAKEN_DOWN' AND actor_id = ${who} AND outcome = 'success'`;
    expect(a!.subject_id).toBe(w.t);
    expect(a!.details).toMatchObject({ chapterId: w.ch, version: 1, role: 'teacher' });
    expect(JSON.stringify(a!.details)).not.toContain('mislead'); // the reason text lives on the takedown row only
  });

  it('a PARENT version under takedown is hidden from the students, from the linked teacher and from the reader list; the parent sees it marked', async () => {
    const w = await world();
    expect(await takeDownDiagram(sql, superadmin, w.parentV1, REASON)).toEqual({ ok: true });
    expect((await readChapter(sql, { id: w.a, role: 'student' }, w.view, w.ch))!.parent).toBeNull();
    expect((await readChapter(sql, { id: w.t, role: 'teacher' }, w.view, w.ch))!.parent).toBeNull();
    expect(
      (await readChapter(sql, { id: w.parent, role: 'parent' }, { ...w.view, isOwner: true }, w.ch))!.parent,
    ).toBeNull();
    const av = await getAuthorView(sql, w.parent, w.ch);
    expect(av.ok && av.value.published).toMatchObject({ version: 1, takenDown: true });
    // The corrective path for the author: a new version, which is a different version and is visible.
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent v2, corrected'));
    expect(await publish(sql, w.parent, w.ch)).toMatchObject({ ok: true, value: { version: 2 } });
    expect((await readChapter(sql, { id: w.a, role: 'student' }, w.view, w.ch))!.parent?.version).toBe(2);
  });

  it('a version that was already replaced (superseded) can be taken down too, and stays out of every reader view', async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent v2'));
    await publish(sql, w.parent, w.ch);
    expect(await takeDownDiagram(sql, superadmin, w.parentV1, REASON)).toEqual({ ok: true });
    expect((await readChapter(sql, { id: w.a, role: 'student' }, w.view, w.ch))!.parent?.version).toBe(2);
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 takedown: the database refuses on its own', () => {
  it('an insert by anyone but the Super Admin or a permitted Admin is refused, whatever the application does', async () => {
    const w = await world();
    const without = await admin(['audit_log']);
    for (const who of [without, w.parent, w.t]) {
      await expect(
        sql`INSERT INTO concept_diagram_takedowns (diagram_id, taken_down_by, reason) VALUES (${w.teacherV1}, ${who}, ${REASON})`,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('a takedown row cannot be deleted, rewritten or restored twice; a draft cannot be taken down; one active takedown per version', async () => {
    const w = await world();
    await takeDownDiagram(sql, superadmin, w.teacherV1, REASON);
    await expect(sql`DELETE FROM concept_diagram_takedowns WHERE diagram_id = ${w.teacherV1}`).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      sql`UPDATE concept_diagram_takedowns SET reason = 'rewritten reason text' WHERE diagram_id = ${w.teacherV1}`,
    ).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      sql`INSERT INTO concept_diagram_takedowns (diagram_id, taken_down_by, reason) VALUES (${w.teacherV1}, ${superadmin}, ${REASON})`,
    ).rejects.toMatchObject({ code: '23505' });
    await restoreDiagram(sql, superadmin, w.teacherV1, RESTORE);
    await expect(
      sql`UPDATE concept_diagram_takedowns SET restored_at = now(), restore_reason = ${RESTORE}, restored_by = ${superadmin} WHERE diagram_id = ${w.teacherV1}`,
    ).rejects.toMatchObject({ code: '23514' });
    await startDraft(sql, w.t, w.ch);
    const draft = await w.id(w.t, 2);
    await expect(
      sql`INSERT INTO concept_diagram_takedowns (diagram_id, taken_down_by, reason) VALUES (${draft}, ${superadmin}, ${REASON})`,
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('without the takedown table readers fail closed (nothing is shown)', async () => {
    const d = await freshDatabase('rd1notd', RD1_DUAL_AUTHOR_SQL);
    try {
      expect(await conceptDiagramsReadable(d.sql)).toBe(true);
      await d.sql.unsafe('DROP TABLE concept_diagram_takedowns CASCADE');
      expect(await conceptDiagramsReadable(d.sql)).toBe(false);
    } finally {
      await d.drop();
    }
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 oversight permission: its own candidate SQL', () => {
  it('without it, no Admin can hold the permission (only the Super Admin oversees); its rollback refuses while one holds it', async () => {
    const d = await freshDatabase('rd1perm', RD1_DUAL_AUTHOR_SQL);
    try {
      const s = d.sql;
      expect(await oversightPermissionInstalled(s)).toBe(false);
      const sa = await createAdult(s, 'superadmin');
      const a = await createAdult(s, 'admin');
      await expect(
        s`INSERT INTO admin_permissions (account_id, permissions, granted_by) VALUES (${a}, ${['content_oversight']}, ${sa})`,
      ).rejects.toMatchObject({ code: '23514' });
      expect(await mayOversee(s, sa)).toBe(true);
      expect(await mayOversee(s, a)).toBe(false);
      await s.unsafe(await readFile(RD1_OVERSIGHT_SQL[0]!, 'utf8'));
      expect(await oversightPermissionInstalled(s)).toBe(true);
      await s`INSERT INTO admin_permissions (account_id, permissions, granted_by) VALUES (${a}, ${['content_oversight']}, ${sa})`;
      expect(await mayOversee(s, a)).toBe(true);
      const rollback = await readFile(RD1_OVERSIGHT_ROLLBACK_SQL, 'utf8');
      await expect(s.unsafe(rollback)).rejects.toMatchObject({ code: '23514' });
      expect(await oversightPermissionInstalled(s)).toBe(true); // unchanged by the refused rollback
      await s`UPDATE admin_permissions SET permissions = ${['audit_log']} WHERE account_id = ${a}`;
      await s.unsafe(rollback);
      expect(await oversightPermissionInstalled(s)).toBe(false);
    } finally {
      await d.drop();
    }
  });
});

// ============================================================================================
// Audit policy (PO direction 14 Nov 2026, 23:08 IST): every submitted attempt ends in exactly one
// audit row; a refusal row cannot be lost when the business transaction is rejected.
describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 oversight: audit outcome for every attempt', () => {
  type Row = { event_type: string; outcome: string; subject_id: string | null; details: Record<string, unknown> };
  const trail = (actor: string) =>
    sql<Row[]>`SELECT event_type, outcome, subject_id, details FROM audit_events
               WHERE actor_id = ${actor} AND (event_type IN ('CONCEPT_DIAGRAM_TAKEN_DOWN', 'CONCEPT_DIAGRAM_RESTORED'))
               ORDER BY id`;
  const takedowns = async (id: string) =>
    (
      await sql<{ s: string }[]>`SELECT coalesce(string_agg(concat_ws('|', id, taken_down_by, reason, taken_down_at,
          restored_by, restore_reason, restored_at), ';' ORDER BY taken_down_at, id), '') AS s
        FROM concept_diagram_takedowns WHERE diagram_id = ${id}`
    )[0]!.s;
  const NONE = '00000000-0000-4000-8000-00000000dead';

  it('take down: one row per attempt for success, invalid reason, missing version, malformed id, a draft and already-down', async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    await startDraft(sql, w.t, w.ch); // teacher v2, a draft
    const draft = await w.id(w.t, 2);
    const steps: Array<[string, unknown, object, string, string | null]> = [
      [w.teacherV1, 'too short', { ok: false, reason: 'reason' }, 'failure', 'reason'],
      [w.teacherV1, undefined, { ok: false, reason: 'reason' }, 'failure', 'reason'],
      [w.teacherV1, 'x'.repeat(501), { ok: false, reason: 'reason' }, 'failure', 'reason'],
      [NONE, REASON, { ok: false, reason: 'not_found' }, 'failure', 'not_found'],
      ['not-a-uuid', REASON, { ok: false, reason: 'not_found' }, 'failure', 'not_found'],
      [draft, REASON, { ok: false, reason: 'not_found' }, 'failure', 'not_found'],
      [w.teacherV1, REASON, { ok: true }, 'success', null],
      [w.teacherV1, REASON, { ok: false, reason: 'already_down' }, 'failure', 'already_down'],
    ];
    let n = 0;
    for (const [id, reason, result, outcome, detail] of steps) {
      const before = await takedowns(w.teacherV1);
      expect(await takeDownDiagram(sql, who, id, reason), `${detail}`).toEqual(result);
      const rows = await trail(who);
      expect(rows.length, 'exactly one new audit row per attempt').toBe(++n);
      const last = rows[rows.length - 1]!;
      expect(last.event_type).toBe('CONCEPT_DIAGRAM_TAKEN_DOWN');
      expect(last.outcome).toBe(outcome);
      if (detail) {
        expect(last.details.result).toBe(detail);
        expect(last.subject_id).toBeNull();
        expect(await takedowns(w.teacherV1), 'a refused attempt changes nothing').toBe(before);
      } else {
        expect(last.details).not.toHaveProperty('result');
        expect(last.details).toMatchObject({ diagramId: w.teacherV1, chapterId: w.ch, version: 1, role: 'teacher' });
        expect(last.subject_id).toBe(w.t);
      }
      expect(last.details.diagramId).toBe(id === 'not-a-uuid' ? 'invalid' : id);
      // The reason text is never copied into the audit log; only its length, for a refused reason.
      expect(JSON.stringify(last.details)).not.toContain('mislead');
      expect(JSON.stringify(last.details)).not.toContain('too short');
    }
    expect((await trail(who))[0]!.details.reasonLength).toBe(9);
    expect((await sql`SELECT 1 FROM concept_diagram_takedowns WHERE diagram_id = ${draft}`).length).toBe(0);
  });

  it('restore: one row per attempt for not-taken-down, invalid reason, missing version, a draft, success and a second restore', async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    await startDraft(sql, w.t, w.ch);
    const draft = await w.id(w.t, 2);
    expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: false, reason: 'not_down' }); // never taken down
    expect(await takeDownDiagram(sql, superadmin, w.teacherV1, REASON)).toEqual({ ok: true });
    const down = await takedowns(w.teacherV1);
    expect(await restoreDiagram(sql, who, w.teacherV1, 'short')).toEqual({ ok: false, reason: 'reason' });
    expect(await restoreDiagram(sql, who, NONE, RESTORE)).toEqual({ ok: false, reason: 'not_found' });
    expect(await restoreDiagram(sql, who, draft, RESTORE)).toEqual({ ok: false, reason: 'not_found' });
    expect(await restoreDiagram(sql, who, w.parentV1, RESTORE)).toEqual({ ok: false, reason: 'not_down' }); // another version
    expect(await takedowns(w.teacherV1)).toBe(down); // four refusals changed nothing
    expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: true });
    expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: false, reason: 'not_down' }); // restored already
    const rows = await trail(who);
    expect(rows.map((r) => [r.outcome, r.details.result ?? null])).toEqual([
      ['failure', 'not_down'],
      ['failure', 'reason'],
      ['failure', 'not_found'],
      ['failure', 'not_found'],
      ['failure', 'not_down'],
      ['success', null],
      ['failure', 'not_down'],
    ]);
    expect(rows.every((r) => r.event_type === 'CONCEPT_DIAGRAM_RESTORED')).toBe(true);
    expect(rows[5]!.subject_id).toBe(w.t);
    expect(JSON.stringify(rows.map((r) => r.details))).not.toContain('acceptable'); // restore reason text not in the log
  });

  it('unauthorised attempts: each role gets one denied row per attempt, with the result named; a turned-off Admin too', async () => {
    const w = await world();
    const without = await admin(['accounts', 'audit_log']);
    const off = await admin(['content_oversight']);
    await sql`UPDATE accounts SET status = 'deactivated' WHERE id = ${off}`;
    for (const who of [without, off, w.parent, w.t, w.a]) {
      expect(await takeDownDiagram(sql, who, w.teacherV1, REASON)).toEqual({ ok: false, reason: 'denied' });
      expect(await restoreDiagram(sql, who, w.teacherV1, RESTORE)).toEqual({ ok: false, reason: 'denied' });
      // Denied comes first: a refused actor learns nothing about the version or the reason.
      expect(await takeDownDiagram(sql, who, NONE, 'short')).toEqual({ ok: false, reason: 'denied' });
      const rows = await trail(who);
      expect(rows.map((r) => [r.event_type, r.outcome, r.details.result])).toEqual([
        ['CONCEPT_DIAGRAM_TAKEN_DOWN', 'denied', 'permission'],
        ['CONCEPT_DIAGRAM_RESTORED', 'denied', 'permission'],
        ['CONCEPT_DIAGRAM_TAKEN_DOWN', 'denied', 'permission'],
      ]);
    }
    expect(await takedowns(w.teacherV1)).toBe('');
  });

  it('refusals decided before the server function (signed out, wrong role, security check not finished) are recorded as denied', async () => {
    const w = await world();
    const pending = await admin(['content_oversight']);
    await auditOversightRefusal(sql, 'CONCEPT_DIAGRAM_TAKEN_DOWN', pending, 'security_check', {
      diagramId: w.teacherV1,
    });
    await auditOversightRefusal(sql, 'CONCEPT_DIAGRAM_RESTORED', w.parent, 'role', { diagramId: w.teacherV1 });
    expect((await trail(pending)).map((r) => [r.outcome, r.details.result])).toEqual([['denied', 'security_check']]);
    expect((await trail(w.parent)).map((r) => [r.outcome, r.details.result])).toEqual([['denied', 'role']]);
    const marker = `signed-out-${Date.now()}`;
    await auditOversightRefusal(sql, 'CONCEPT_DIAGRAM_TAKEN_DOWN', null, 'signed_out', {
      diagramId: 'invalid',
      marker,
    });
    const [anon] = await sql<Row[]>`SELECT event_type, outcome, subject_id, details FROM audit_events
      WHERE actor_id IS NULL AND details->>'marker' = ${marker}`;
    expect(anon).toMatchObject({ outcome: 'denied', details: { result: 'signed_out' } });
  });

  it('the audit row survives a REJECTED business transaction (take down and restore), and nothing else was written', async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    // Make the database reject the business transaction after the application has started it.
    await sql.unsafe(`
      CREATE FUNCTION test_reject_takedown() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test: transaction rejected' USING ERRCODE = 'P0001'; END $$;
      CREATE TRIGGER a_test_reject_takedown BEFORE INSERT ON concept_diagram_takedowns
        FOR EACH ROW EXECUTE FUNCTION test_reject_takedown();`);
    try {
      await expect(takeDownDiagram(sql, who, w.teacherV1, REASON)).rejects.toThrow(/transaction rejected/);
    } finally {
      await sql.unsafe('DROP TRIGGER a_test_reject_takedown ON concept_diagram_takedowns');
    }
    expect(await takedowns(w.teacherV1)).toBe(''); // rolled back
    expect((await trail(who)).map((r) => [r.event_type, r.outcome, r.details.result])).toEqual([
      ['CONCEPT_DIAGRAM_TAKEN_DOWN', 'failure', 'error'],
    ]);

    expect(await takeDownDiagram(sql, who, w.teacherV1, REASON)).toEqual({ ok: true });
    const down = await takedowns(w.teacherV1);
    await sql.unsafe(`
      CREATE TRIGGER a_test_reject_takedown BEFORE UPDATE ON concept_diagram_takedowns
        FOR EACH ROW EXECUTE FUNCTION test_reject_takedown();`);
    try {
      await expect(restoreDiagram(sql, who, w.teacherV1, RESTORE)).rejects.toThrow(/transaction rejected/);
    } finally {
      await sql.unsafe(
        'DROP TRIGGER a_test_reject_takedown ON concept_diagram_takedowns; DROP FUNCTION test_reject_takedown()',
      );
    }
    expect(await takedowns(w.teacherV1)).toBe(down); // still taken down, unchanged
    expect((await trail(who)).map((r) => [r.event_type, r.outcome, r.details.result ?? null])).toEqual([
      ['CONCEPT_DIAGRAM_TAKEN_DOWN', 'failure', 'error'],
      ['CONCEPT_DIAGRAM_TAKEN_DOWN', 'success', null],
      ['CONCEPT_DIAGRAM_RESTORED', 'failure', 'error'],
    ]);
  });

  it('a success row and its change stand or fall together: if the audit row cannot be written, nothing is taken down', async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    await sql.unsafe(`
      CREATE FUNCTION test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test: audit rejected' USING ERRCODE = 'P0001'; END $$;
      CREATE TRIGGER a_test_reject_audit BEFORE INSERT ON audit_events
        FOR EACH ROW WHEN (NEW.outcome = 'success' AND NEW.event_type = 'CONCEPT_DIAGRAM_TAKEN_DOWN')
        EXECUTE FUNCTION test_reject_audit();`);
    try {
      await expect(takeDownDiagram(sql, who, w.teacherV1, REASON)).rejects.toThrow(/audit rejected/);
    } finally {
      await sql.unsafe('DROP TRIGGER a_test_reject_audit ON audit_events; DROP FUNCTION test_reject_audit()');
    }
    expect(await takedowns(w.teacherV1)).toBe('');
    expect((await trail(who)).map((r) => [r.outcome, r.details.result])).toEqual([['failure', 'error']]);
  });

  it('reading a chapter that does not exist is recorded too', async () => {
    const who = await admin(['content_oversight']);
    expect(await readOversightChapter(sql, who, NONE)).toBeNull();
    expect(await readOversightChapter(sql, who, 'not-a-uuid')).toBeNull();
    const rows = await sql<Row[]>`SELECT event_type, outcome, subject_id, details FROM audit_events
      WHERE actor_id = ${who} AND event_type = 'CONCEPT_DIAGRAM_ADMIN_READ' ORDER BY id`;
    expect(rows.map((r) => [r.outcome, r.details.result, r.details.chapterId])).toEqual([
      ['failure', 'not_found', NONE],
      ['failure', 'not_found', 'invalid'],
    ]);
  });
});

describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)('RD-1 oversight: what a permitted Admin can NOT see', () => {
  it('no draft, no child identity, no lesson and no book page: only titles, author names, released diagrams and takedown history', async () => {
    const w = await world();
    const who = await admin(['content_oversight']);
    await startDraft(sql, w.t, w.ch);
    await saveDraft(sql, w.t, w.ch, content('TEACHER DRAFT ONLY (sample)'));
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('PARENT DRAFT ONLY (sample)'));
    await takeDownDiagram(sql, who, w.teacherV1, REASON);
    const kids = await sql<{ id: string; username: string | null; display_name: string }[]>`
      SELECT id, username, display_name FROM accounts WHERE id IN (${w.a}, ${w.b})`;
    const [p] = await sql<{ email: string }[]>`SELECT email FROM accounts WHERE id = ${w.parent}`;
    const seen = JSON.stringify([await listOversightChapters(sql, who), await readOversightChapter(sql, who, w.ch)]);
    expect(seen).toContain('Teacher v1'); // released content is there
    expect(seen).toContain(REASON); // and the takedown history
    expect(seen).not.toContain('DRAFT ONLY'); // never a draft, of either author
    for (const k of kids) {
      expect(seen).not.toContain(k.id);
      expect(seen).not.toContain(k.display_name);
      if (k.username) expect(seen).not.toContain(k.username);
    }
    expect(seen).not.toContain(p!.email);
    // The view has exactly these fields: nothing about lessons, files, pages or students beyond a count.
    const view = (await readOversightChapter(sql, who, w.ch))!;
    expect(Object.keys(view).sort()).toEqual(['bookTitle', 'chapterNumber', 'chapterTitle', 'versions']);
    expect(Object.keys(view.versions[0]!).sort()).toEqual(
      [
        'authorName',
        'authorRole',
        'content',
        'currentStudents',
        'diagramId',
        'history',
        'publishedAt',
        'status',
        'takedown',
        'version',
      ].sort(),
    );
    const list = (await listOversightChapters(sql, who))!;
    expect(Object.keys(list[0]!).sort()).toEqual(
      [
        'bookTitle',
        'chapterId',
        'chapterNumber',
        'chapterTitle',
        'ownerName',
        'released',
        'subject',
        'takenDown',
      ].sort(),
    );
    // The permission opens nothing else: this Admin holds no other admin permission.
    expect((await sql`SELECT permissions FROM admin_permissions WHERE account_id = ${who}`)[0]!.permissions).toEqual([
      'content_oversight',
    ]);
  });
});

// ============================================================================================
// Takedown business behaviour (PO, 14 Nov 2026, 23:08 IST): version-level; restoration shows the
// SAME version again and creates no publication history.
describe.skipIf(RD1_DUAL_AUTHOR_SQL.length === 0)(
  'RD-1 takedown is version-level; restoration recreates nothing',
  () => {
    it('one takedown hides the version from EVERY student who has it and from no other version; restoring re-shows the same rows', async () => {
      const w = await world();
      // The teacher's v1 goes to both children; then v2 goes to child a only (b keeps v1).
      await activeLink(sql, { teacher: w.t, child: w.b, parent: w.parent, subjects: ['science'] });
      expect(await publish(sql, w.t, w.ch)).toMatchObject({ ok: true }); // v1 -> b as well
      const snapshot = async () =>
        (
          await sql<{ s: string }[]>`SELECT concat_ws(' # ',
          (SELECT string_agg(to_jsonb(d)::text, ';' ORDER BY d.id)
             FROM chapter_concept_diagrams d WHERE chapter_id = ${w.ch}),
          (SELECT string_agg(to_jsonb(p)::text, ';' ORDER BY p.id) FROM concept_diagram_publications p WHERE p.chapter_id = ${w.ch}),
          (SELECT string_agg(to_jsonb(n)::text, ';' ORDER BY to_jsonb(n)::text) FROM concept_nodes n
             JOIN chapter_concept_diagrams d ON d.id = n.diagram_id WHERE d.chapter_id = ${w.ch}),
          (SELECT string_agg(to_jsonb(x)::text, ';') FROM concept_diagram_series x WHERE x.chapter_id = ${w.ch})) AS s`
        )[0]!.s;
      const teacherVersions = async (child: string) =>
        (await readChapter(sql, { id: child, role: 'student' }, w.view, w.ch))!.teachers.map((t) => t.version);
      const before = await snapshot();
      expect(await teacherVersions(w.a)).toEqual([1]);
      expect(await teacherVersions(w.b)).toEqual([1]);

      expect(await takeDownDiagram(sql, superadmin, w.teacherV1, REASON)).toEqual({ ok: true });
      expect(await teacherVersions(w.a)).toEqual([]); // every student who had this version
      expect(await teacherVersions(w.b)).toEqual([]);
      for (const child of [w.a, w.b]) {
        expect((await readChapter(sql, { id: child, role: 'student' }, w.view, w.ch))!.parent?.version).toBe(1); // other versions untouched
      }
      expect(await snapshot()).toBe(before); // every diagram, publication, concept and series row is byte-for-byte the same

      expect(await restoreDiagram(sql, superadmin, w.teacherV1, RESTORE)).toEqual({ ok: true });
      expect(await teacherVersions(w.a)).toEqual([1]); // the same version, for the same students
      expect(await teacherVersions(w.b)).toEqual([1]);
      expect(await snapshot()).toBe(before); // restoration wrote nothing but the takedown row: no new publication history
      expect(
        (await sql`SELECT count(*)::int AS n FROM concept_diagram_takedowns WHERE diagram_id = ${w.teacherV1}`)[0]!.n,
      ).toBe(1);
    });
  },
);
