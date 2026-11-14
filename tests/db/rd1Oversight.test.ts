import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listOversightChapters,
  mayOversee,
  oversightPermissionInstalled,
  readOversightChapter,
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
    expect(await audits('CONCEPT_DIAGRAM_TAKEN_DOWN', who)).toEqual(['success']); // 'already down' is not an attempt worth an entry
    expect(await audits('CONCEPT_DIAGRAM_RESTORED', who)).toEqual(['success']);
    expect(await audits('CONCEPT_DIAGRAM_TAKEN_DOWN', superadmin)).toContain('success');
    const [a] =
      await sql`SELECT subject_id, details FROM audit_events WHERE event_type = 'CONCEPT_DIAGRAM_TAKEN_DOWN' AND actor_id = ${who}`;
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
