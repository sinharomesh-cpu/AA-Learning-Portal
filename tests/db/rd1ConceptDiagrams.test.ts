import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';
import {
  authorChapter,
  conceptDiagramLimits,
  conceptDiagramsAuthoringReady,
  conceptDiagramsReadable,
  discardDraft,
  getAuthorView,
  publish,
  readChapter,
  saveDraft,
  startDraft,
  teacherAuthorableChapters,
  adminReadChapterDiagrams,
} from '@/server/conceptDiagrams';
import { observeSchema, schemaDifferences } from '@/server/conceptDiagramSchema';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { activeLink, createAdult, createChild } from './helpers';
import { freshDatabase, type Pg } from './concurrency';

/**
 * RD-1 dual author: server module against the LOCAL SQL candidate v7 (NEW LOCAL IMPLEMENTATION).
 * AA_RD1_DUAL_AUTHOR_SQL=<v7 sql>,<D1 config>. Synthetic identities only; throw-away database.
 * Acceptance-matrix ids in brackets.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;
const MAIN = FILES.find((f) => !/limits/.test(f));
const LIMITS = FILES.find((f) => /limits/.test(f));

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  if (!FILES.length) return;
  db = await freshDatabase('rd1cd', FILES);
  sql = db.sql;
});
afterAll(async () => db?.drop());

const content = (title: string, extra = 1): DiagramContent => ({
  nodes: [
    {
      id: 'centre',
      parentId: null,
      position: 0,
      title,
      explanation: 'What the chapter is about.',
      example: null,
      source: null,
      linkLabel: null,
    },
    ...Array.from({ length: extra }, (_, i) => ({
      id: `n${i}`,
      parentId: 'centre',
      position: i,
      title: `Idea ${i}`,
      explanation: 'A short synthetic explanation.',
      example: null,
      source: 'Page 3',
      linkLabel: 'includes',
    })),
  ],
  links: [],
  sourceNote: null,
});

/** Parent, two children (A, B) in science, one published book given to both, two chapters. */
async function world() {
  const parent = await createAdult(sql, 'parent');
  const a = await createChild(sql, parent);
  const b = await createChild(sql, parent);
  for (const k of [a, b]) await sql`UPDATE student_profiles SET subjects = ${['science']} WHERE account_id = ${k}`;
  const [bk] = await sql<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
    VALUES (${parent}, 'Sample science book', 'science', 'chapter_files') RETURNING id`;
  const [c1] = await sql<
    { id: string }[]
  >`INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 1, 'Plants (sample)') RETURNING id`;
  const [c2] = await sql<{ id: string }[]>`
    INSERT INTO book_chapters (book_id, number, title, complete) VALUES (${bk!.id}, 2, 'Water (sample)', false) RETURNING id`;
  await sql`INSERT INTO book_children (book_id, student_id) VALUES (${bk!.id}, ${a}), (${bk!.id}, ${b})`;
  await sql`UPDATE books SET status = 'published' WHERE id = ${bk!.id}`;
  const sa = await createAdult(sql, 'superadmin');
  const teacher = async (kids: string[]) => {
    const t = await createAdult(sql, 'teacher');
    await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${t}, 'self_registered', 'approved', ${['science']}, ${[5]}, ${sa}, now())`;
    for (const k of kids) await activeLink(sql, { teacher: t, child: k, parent, subjects: ['science'] });
    return t;
  };
  const tA = await teacher([a, b]);
  const tB = await teacher([a]);
  const book = {
    id: bk!.id,
    title: 'Sample science book',
    isOwner: false,
    chapters: [{ id: c1!.id, title: 'Plants (sample)' }],
  };
  return { parent, a, b, book: bk!.id, ch: c1!.id, incomplete: c2!.id, tA, tB, bookView: book };
}

describe.skipIf(FILES.length === 0)('RD-1 dual author server (candidate v7)', () => {
  it('[AC-18 baseline] readiness: the installed candidate matches the expected fingerprints; D1 limits read from the DB', async () => {
    expect(schemaDifferences(await observeSchema(sql))).toEqual([]);
    expect(await conceptDiagramLimits(sql)).toEqual({ maxNodes: 40, maxLinks: 40 });
    expect(await conceptDiagramsAuthoringReady(sql)).toBe(true);
    expect(await conceptDiagramsReadable(sql)).toBe(true);
  });

  it('[AC-01] a parent drafts on an incomplete chapter, but publishes only a complete one', async () => {
    const w = await world();
    expect(await startDraft(sql, w.parent, w.incomplete)).toEqual({ ok: true, value: { version: 1 } });
    expect((await saveDraft(sql, w.parent, w.incomplete, content('Water'))).ok).toBe(true);
    const r = await publish(sql, w.parent, w.incomplete);
    expect(r).toMatchObject({ ok: false, error: 'publish_refused' });
    expect(await authorChapter(sql, w.tA, w.incomplete)).toBeNull(); // teachers need a complete chapter
  });

  it("[AC-03 AC-04 AC-05 SEC-1] parent and teacher series are independent; neither can see or touch the other's draft", async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent private draft'));
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher A private draft'));
    const pv = await getAuthorView(sql, w.parent, w.ch);
    const tv = await getAuthorView(sql, w.tA, w.ch);
    const tb = await getAuthorView(sql, w.tB, w.ch);
    expect(pv.ok && pv.value.draft?.content.nodes[0]!.title).toBe('Parent private draft');
    expect(tv.ok && tv.value.draft?.content.nodes[0]!.title).toBe('Teacher A private draft');
    expect(tb.ok && tb.value.draft).toBeNull(); // teacher B has no draft; never sees A's
    // Discarding is author-scoped: teacher B discarding removes nothing of A's or the parent's.
    expect(await discardDraft(sql, w.tB, w.ch)).toMatchObject({ ok: false, error: 'no_draft' });
    expect(
      (
        await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch} AND status = 'draft'`
      )[0]!.n,
    ).toBe(2);
  });

  it('[AC-05 AC-07] an unrelated parent or an out-of-scope teacher gets not_found, with no detail', async () => {
    const w = await world();
    const other = await createAdult(sql, 'parent');
    expect(await startDraft(sql, other, w.ch)).toEqual({ ok: false, error: 'not_found', detail: undefined });
    const stranger = await createAdult(sql, 'teacher');
    expect(await getAuthorView(sql, stranger, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await startDraft(sql, w.a, w.ch)).toMatchObject({ ok: false, error: 'not_found' }); // a student never authors
  });

  it('[AC-16 D2] version numbers are never reused, including after a discard', async () => {
    const w = await world();
    expect(await startDraft(sql, w.parent, w.ch)).toEqual({ ok: true, value: { version: 1 } });
    expect((await discardDraft(sql, w.parent, w.ch)).ok).toBe(true);
    expect(await startDraft(sql, w.parent, w.ch)).toEqual({ ok: true, value: { version: 2 } });
    await saveDraft(sql, w.parent, w.ch, content('v2'));
    expect(await publish(sql, w.parent, w.ch)).toEqual({ ok: true, value: { version: 2, recipients: 0 } });
    expect(await startDraft(sql, w.parent, w.ch)).toEqual({ ok: true, value: { version: 3 } });
  });

  it('[AC-02 AC-10 AC-08] teacher one-click publish goes to the server-computed scope; per-student supersession', async () => {
    const w = await world();
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher v1'));
    expect(await publish(sql, w.tA, w.ch)).toEqual({ ok: true, value: { version: 1, recipients: 2 } });
    // Student B leaves teacher A's scope (link ended); v2 goes only to A; B keeps v1.
    await sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${w.tA} AND student_id = ${w.b}`;
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher v2'));
    expect(await publish(sql, w.tA, w.ch)).toEqual({ ok: true, value: { version: 2, recipients: 1 } });
    const ra = await readChapter(sql, { id: w.a, role: 'student' }, w.bookView, w.ch);
    const rb = await readChapter(sql, { id: w.b, role: 'student' }, w.bookView, w.ch);
    expect(ra!.teachers.map((t) => t.version)).toEqual([2]);
    expect(rb!.teachers.map((t) => t.version)).toEqual([1]); // unlinking keeps the student's publication
    const audits =
      await sql`SELECT subject_id FROM audit_events WHERE event_type = 'CONCEPT_DIAGRAM_PUBLISHED_TO_STUDENT' AND actor_id = ${w.tA}`;
    expect(audits.length).toBe(3);
  });

  it('[AC-06 AC-07 AC-12 AC-13 SEC-2] readers: published only, source-labelled; never drafts; teacher sees parent read-only, never another teacher', async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent published'));
    await publish(sql, w.parent, w.ch);
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent next draft (hidden)'));
    await startDraft(sql, w.tB, w.ch);
    await saveDraft(sql, w.tB, w.ch, content('Teacher B published'));
    await publish(sql, w.tB, w.ch); // only student A is in B's scope
    const ra = await readChapter(sql, { id: w.a, role: 'student' }, w.bookView, w.ch);
    expect(ra!.parent?.content.nodes[0]!.title).toBe('Parent published');
    expect(ra!.teachers.map((t) => t.content.nodes[0]!.title)).toEqual(['Teacher B published']);
    const rb = await readChapter(sql, { id: w.b, role: 'student' }, w.bookView, w.ch);
    expect(rb!.teachers).toEqual([]); // another student's publication is never shown
    const rp = await readChapter(sql, { id: w.parent, role: 'parent' }, { ...w.bookView, isOwner: true }, w.ch);
    expect(rp!.perChild.map((c) => c.childId)).toEqual([w.a]);
    const rtA = await readChapter(sql, { id: w.tA, role: 'teacher' }, w.bookView, w.ch);
    expect(rtA!.parent?.content.nodes[0]!.title).toBe('Parent published');
    expect(rtA!.teachers).toEqual([]); // teacher A never reads teacher B's content
    expect(JSON.stringify([ra, rb, rp, rtA])).not.toContain('hidden');
  });

  it('[AC-11] publishing is atomic: one unauthorised recipient refuses the whole publication', async () => {
    const w = await world();
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher'));
    const [d] = await sql<
      { id: string }[]
    >`SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch} AND author_id = ${w.tA}`;
    const stranger = await createChild(sql, await createAdult(sql, 'parent'));
    await expect(
      sql`SELECT concept_diagram_publish_to_students(${d!.id}, ${w.tA}, ${[w.a, stranger]}::uuid[])`,
    ).rejects.toMatchObject({
      code: '42501',
    });
    expect(
      (await sql`SELECT count(*)::int AS n FROM concept_diagram_publications WHERE author_id = ${w.tA}`)[0]!.n,
    ).toBe(0);
  });

  it('[AC-15] limits come from the DB: 41 concepts are refused', async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    expect(await saveDraft(sql, w.parent, w.ch, content('Big', 40))).toMatchObject({ ok: false, error: 'too_many' });
  });

  it('[AC-02] teacher chapter list shows only chapters in scope', async () => {
    const w = await world();
    const list = await teacherAuthorableChapters(sql, w.tB);
    expect(list.filter((c) => c.chapterId === w.ch)).toHaveLength(1);
    expect(list.some((c) => c.chapterId === w.incomplete)).toBe(false);
  });

  it('[AC-29 AC-30 AC-31] teacher hard delete is refused while the teacher has content; student delete removes only their publications', async () => {
    const w = await world();
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher'));
    // Published through the database function directly, so no audit row names the students: a
    // student account with audit history cannot be hard-deleted at all (pre-existing rule:
    // audit_events is append-only), which is outside RD-1. This checks the RD-1 cascade only.
    const [d] = await sql<
      { id: string }[]
    >`SELECT id FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch} AND author_id = ${w.tA}`;
    await sql`SELECT concept_diagram_publish_to_students(${d!.id}, ${w.tA}, ${[w.a, w.b]}::uuid[])`;
    await expect(sql`DELETE FROM accounts WHERE id = ${w.tA}`).rejects.toBeTruthy();
    await sql`DELETE FROM accounts WHERE id = ${w.b}`;
    const left = await sql`SELECT student_id FROM concept_diagram_publications WHERE author_id = ${w.tA}`;
    expect(left.map((r) => r.student_id)).toEqual([w.a]);
    await expect(sql`DELETE FROM book_chapters WHERE id = ${w.ch}`).rejects.toMatchObject({ code: '23001' });
  });
  it('[AC-08 AC-09] a teacher who loses the link is refused and the draft is hidden but kept; relinking resumes it', async () => {
    const w = await world();
    await startDraft(sql, w.tB, w.ch);
    await saveDraft(sql, w.tB, w.ch, content('Teacher B kept draft'));
    await sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${w.tB}`;
    expect(await getAuthorView(sql, w.tB, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await saveDraft(sql, w.tB, w.ch, content('After unlink'))).toMatchObject({ ok: false, error: 'not_found' });
    expect(await publish(sql, w.tB, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect((await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE author_id = ${w.tB}`)[0]!.n).toBe(
      1,
    );
    await activeLink(sql, { teacher: w.tB, child: w.a, parent: w.parent, subjects: ['science'] });
    const v = await getAuthorView(sql, w.tB, w.ch);
    expect(v.ok && v.value.draft?.content.nodes[0]!.title).toBe('Teacher B kept draft');
  });

  it('[AC-32] no admin write path: an Admin or Super Admin session cannot start, save, discard or publish any diagram', async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent draft'));
    const admin = await createAdult(sql, 'superadmin');
    const before = (await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch}`)[0]!
      .n;
    expect(await startDraft(sql, admin, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await saveDraft(sql, admin, w.ch, content('Admin edit'))).toMatchObject({ ok: false, error: 'not_found' });
    expect(await discardDraft(sql, admin, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await publish(sql, admin, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await getAuthorView(sql, admin, w.ch)).toMatchObject({ ok: false, error: 'not_found' });
    expect((await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch}`)[0]!.n).toBe(
      before,
    );
    const pv = await getAuthorView(sql, w.parent, w.ch);
    expect(pv.ok && pv.value.draft?.content.nodes[0]!.title).toBe('Parent draft');
  });

  it('[AC-32] admin oversight: audited read of released versions only; non-admins refused and audited', async () => {
    const w = await world();
    await startDraft(sql, w.parent, w.ch);
    await saveDraft(sql, w.parent, w.ch, content('Parent v1'));
    await publish(sql, w.parent, w.ch);
    await startDraft(sql, w.tA, w.ch);
    await saveDraft(sql, w.tA, w.ch, content('Teacher draft only'));
    const admin = await createAdult(sql, 'superadmin');
    const r = await adminReadChapterDiagrams(sql, admin, w.ch);
    expect(r!.map((v) => [v.authorRole, v.version, v.status])).toEqual([['parent', 1, 'published']]);
    expect(JSON.stringify(r)).not.toContain('Teacher draft only');
    expect(await adminReadChapterDiagrams(sql, w.tA, w.ch)).toBeNull();
    const audit = await sql`SELECT outcome FROM audit_events WHERE event_type = 'CONCEPT_DIAGRAM_ADMIN_READ'
                            AND details->>'chapterId' = ${w.ch} ORDER BY occurred_at, id`;
    expect(audit.map((x) => x.outcome)).toEqual(['success', 'denied']);
  });
});

describe.skipIf(!MAIN || !LIMITS)('RD-1 readiness on separate disposable databases (D1 Option A, D1-R1, D1-R2)', () => {
  async function withDb(files: string[], run: (s: Pg) => Promise<void>) {
    const d = await freshDatabase('rd1ready', files);
    try {
      await run(d.sql);
    } finally {
      await d.drop();
    }
  }

  it('[AC-14] without D1: readers work, authoring and publication are unavailable', async () => {
    await withDb([MAIN!], async (s) => {
      expect(await conceptDiagramsReadable(s)).toBe(true);
      expect(await conceptDiagramLimits(s)).toBeNull();
      expect(await conceptDiagramsAuthoringReady(s)).toBe(false);
      const parent = await createAdult(s, 'parent');
      expect(await startDraft(s, parent, '00000000-0000-4000-8000-000000000000')).toMatchObject({
        ok: false,
        error: 'unavailable',
      });
    });
  });

  it.each(['DISABLE', 'ENABLE REPLICA'])('[AC-18] a trigger set to %s makes the schema not ready', async (mode) => {
    await withDb([MAIN!, LIMITS!], async (s) => {
      expect(await conceptDiagramsAuthoringReady(s)).toBe(true);
      await s.unsafe(`ALTER TABLE concept_nodes ${mode} TRIGGER concept_nodes_before_write`);
      expect(schemaDifferences(await observeSchema(s))).toEqual(['trigger concept_nodes.concept_nodes_before_write']);
      expect(await conceptDiagramsAuthoringReady(s)).toBe(false);
      await s.unsafe('ALTER TABLE concept_nodes ENABLE ALWAYS TRIGGER concept_nodes_before_write');
      expect(await conceptDiagramsAuthoringReady(s)).toBe(true); // 'A' counts as enabled
    });
  });

  it('[AC-18 AC-19] an altered function body, a dropped constraint or a missing table fails closed', async () => {
    await withDb([MAIN!, LIMITS!], async (s) => {
      await s.unsafe(
        `CREATE OR REPLACE FUNCTION concept_diagram_problem(p_diagram uuid) RETURNS text LANGUAGE sql AS $$ SELECT NULL::text $$`,
      );
      expect(schemaDifferences(await observeSchema(s))).toContain('function concept_diagram_problem(uuid)');
      await s.unsafe('ALTER TABLE concept_links DROP CONSTRAINT concept_links_check');
      expect(schemaDifferences(await observeSchema(s))).toContain('table concept_links');
      await s.unsafe('DROP TABLE concept_diagram_publications CASCADE');
      expect(schemaDifferences(await observeSchema(s))).toContain('table concept_diagram_publications');
      expect(await conceptDiagramsAuthoringReady(s)).toBe(false);
    });
  });

  it('[AC-18] the fingerprint does not depend on catalog order: an identical index re-created later still matches', async () => {
    // Found by the 14 Nov migration rehearsal: the index part of a table fingerprint was aggregated in
    // catalog order, so the same schema could fingerprint differently (always fail-closed, never open).
    await withDb([MAIN!, LIMITS!], async (s) => {
      await s.unsafe('DROP INDEX concept_nodes_one_centre');
      expect(schemaDifferences(await observeSchema(s))).toEqual(['table concept_nodes']);
      await s.unsafe(
        'CREATE UNIQUE INDEX concept_nodes_one_centre ON concept_nodes (diagram_id) WHERE parent_key IS NULL',
      );
      expect(schemaDifferences(await observeSchema(s))).toEqual([]);
      expect(await conceptDiagramsAuthoringReady(s)).toBe(true);
    });
  });

  it('[AC-17 D3] rollback refuses atomically once any diagram exists; succeeds on an empty schema', async () => {
    const rollback = await readFile(MAIN!.replace('rd1a_concept_diagrams.', 'rd1a_concept_diagrams_rollback.'), 'utf8');
    await withDb([MAIN!, LIMITS!], async (s) => {
      const parent = await createAdult(s, 'parent');
      const [bk] = await s<{ id: string }[]>`INSERT INTO books (owner_id, title, subject, form)
        VALUES (${parent}, 'Sample', 'science', 'chapter_files') RETURNING id`;
      const [c] = await s<
        { id: string }[]
      >`INSERT INTO book_chapters (book_id, number, title) VALUES (${bk!.id}, 1, 'Ch') RETURNING id`;
      await startDraft(s, parent, c!.id);
      await expect(s.unsafe(rollback)).rejects.toBeTruthy();
      expect(await conceptDiagramsAuthoringReady(s)).toBe(true); // nothing dropped
      await discardDraft(s, parent, c!.id);
      // D3: the series row remains after a discard (kept while its chapter exists), so still refused
      await expect(s.unsafe(rollback)).rejects.toMatchObject({ code: '23514' });
      expect(await conceptDiagramsAuthoringReady(s)).toBe(true);
    });
    await withDb([MAIN!, LIMITS!], async (s) => {
      await s.unsafe(rollback); // never used: rolls back cleanly
      expect(await conceptDiagramsReadable(s)).toBe(false);
      expect(await conceptDiagramsAuthoringReady(s)).toBe(false);
    });
  });
});
