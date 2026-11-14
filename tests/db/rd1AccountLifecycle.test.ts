import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RD1_DUAL_AUTHOR_SQL } from './rd1Sql';
import { publish, readChapter, saveDraft, startDraft } from '@/server/conceptDiagrams';
import type { DiagramContent } from '@/lib/conceptDiagram';
import { activeLink, createAdult, createChild } from './helpers';
import { freshDatabase, type Pg } from './concurrency';

/**
 * RD-1 account lifecycle (Test Environment Readiness, 14 Nov 2026; candidate v7). What happens to
 * concept diagrams and their per-student publication history when an account is hard-deleted at the
 * database, or deactivated. The question asked of every case: can removing one account silently
 * remove ANOTHER author's content or publication history? Each case states the mechanism observed
 * (SQLSTATE and constraint or trigger), and compares a snapshot of every RD-1 row before and after.
 *
 * Fixtures are created without audit rows on purpose: an account that appears in audit_events can
 * never be hard-deleted (audit is append-only), which would hide what the RD-1 schema itself does.
 * That platform rule is tested separately below. Synthetic data only; throw-away database.
 */
const FILES = RD1_DUAL_AUTHOR_SQL;

let db: Awaited<ReturnType<typeof freshDatabase>>;
let sql: Pg;
beforeAll(async () => {
  if (!FILES.length) return;
  db = await freshDatabase('rd1life', FILES);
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

/** One family (parent, children a and b), a published book with one chapter, teachers A (a, b) and B (a). */
async function world() {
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
  const sa = await createAdult(sql, 'superadmin');
  const teacher = async (kids: string[]) => {
    const t = await createAdult(sql, 'teacher');
    await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${t}, 'self_registered', 'approved', ${['science']}, ${[5]}, ${sa}, now())`;
    for (const k of kids) await activeLink(sql, { teacher: t, child: k, parent, subjects: ['science'] });
    return t;
  };
  return { parent, a, b, book: bk!.id, ch: c!.id, tA: await teacher([a, b]), tB: await teacher([a]) };
}
type W = Awaited<ReturnType<typeof world>>;

/** Writes content WITHOUT audit rows: the database functions the application itself calls. */
async function draftOf(author: string, chapter: string, title: string): Promise<string> {
  const [d] = await sql<{ id: string }[]>`SELECT concept_diagram_new_draft(${chapter}, ${author}) AS id`;
  // A new draft starts as a copy of the author's latest released version; only an empty one is filled.
  const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM concept_nodes WHERE diagram_id = ${d!.id}`;
  if (n!.n === 0) {
    await sql`INSERT INTO concept_nodes (diagram_id, node_key, parent_key, position, title, explanation)
              VALUES (${d!.id}, 'centre', NULL, 0, ${title}, 'About.'), (${d!.id}, 'n1', 'centre', 0, 'Idea', 'A sample.')`;
  }
  return d!.id;
}
const teacherPublishes = async (w: W, teacher: string, students: string[], title: string) => {
  const id = await draftOf(teacher, w.ch, title);
  await sql`SELECT concept_diagram_publish_to_students(${id}, ${teacher}, ${students}::uuid[])`;
  return id;
};
const parentPublishes = async (parent: string, chapter: string, title: string) => {
  const id = await draftOf(parent, chapter, title);
  await sql`UPDATE chapter_concept_diagrams SET status = 'published', published_by = ${parent} WHERE id = ${id}`;
  return id;
};

/** Every RD-1 row of one chapter, as text: equal snapshots mean nothing was added, changed or removed. */
async function snapshot(chapter: string): Promise<string> {
  const [r] = await sql<{ s: string }[]>`
    SELECT concat_ws(' | ',
      (SELECT string_agg(concat_ws(',', author_id, version, status, author_role), ';' ORDER BY author_id, version)
         FROM chapter_concept_diagrams WHERE chapter_id = ${chapter}),
      (SELECT string_agg(concat_ws(',', author_id, last_version, latest_released), ';' ORDER BY author_id)
         FROM concept_diagram_series WHERE chapter_id = ${chapter}),
      (SELECT string_agg(concat_ws(',', author_id, student_id, version, superseded_at IS NULL), ';' ORDER BY author_id, student_id, version)
         FROM concept_diagram_publications WHERE chapter_id = ${chapter}),
      (SELECT count(*) FROM concept_nodes n JOIN chapter_concept_diagrams d ON d.id = n.diagram_id WHERE d.chapter_id = ${chapter})
    ) AS s`;
  return r!.s;
}
const audited = async (id: string) =>
  (await sql`SELECT 1 FROM audit_events WHERE actor_id = ${id} OR subject_id = ${id} LIMIT 1`).length > 0;
const exists = async (id: string) => (await sql`SELECT 1 FROM accounts WHERE id = ${id}`).length === 1;
const remove = (id: string) =>
  sql`DELETE FROM accounts WHERE id = ${id}`.then(
    () => null,
    (e: { code?: string; message: string; constraint_name?: string }) => e,
  );

describe.skipIf(FILES.length === 0)('RD-1 account lifecycle: hard delete at the database', () => {
  it("PARENT with a teacher's PUBLISHED diagram on their chapter: refused by the chapter guard; nothing removed", async () => {
    const w = await world();
    await parentPublishes(w.parent, w.ch, 'Parent v1');
    await teacherPublishes(w, w.tA, [w.a, w.b], 'Teacher A v1');
    expect(await audited(w.parent)).toBe(false);
    const before = await snapshot(w.ch);
    const e = await remove(w.parent);
    expect(e).toMatchObject({ code: '23001' }); // restrict_violation raised by book_chapters_keep_teacher_diagrams
    expect(e!.message).toMatch(/teacher/i);
    expect(await exists(w.parent)).toBe(true);
    expect(await snapshot(w.ch)).toBe(before); // the parent's own diagram is kept too: the delete is all-or-nothing
  });

  it("PARENT with only a teacher's unpublished DRAFT on their chapter: also refused", async () => {
    const w = await world();
    await draftOf(w.tB, w.ch, 'Teacher B draft');
    const before = await snapshot(w.ch);
    expect(await remove(w.parent)).toMatchObject({ code: '23001' });
    expect(await snapshot(w.ch)).toBe(before);
  });

  it('the same guard refuses deleting the BOOK or the CHAPTER directly', async () => {
    const w = await world();
    await teacherPublishes(w, w.tA, [w.a], 'Teacher A v1');
    const before = await snapshot(w.ch);
    await expect(sql`DELETE FROM books WHERE id = ${w.book}`).rejects.toMatchObject({ code: '23001' });
    await expect(sql`DELETE FROM book_chapters WHERE id = ${w.ch}`).rejects.toMatchObject({ code: '23001' });
    expect(await snapshot(w.ch)).toBe(before);
  });

  it("PARENT with NO teacher content and no audit history: the delete cascades to the parent's OWN books and diagrams only", async () => {
    const w = await world();
    const other = await world(); // a second, unrelated family with parent and teacher content
    await parentPublishes(w.parent, w.ch, 'Parent v1');
    await parentPublishes(other.parent, other.ch, 'Other parent v1');
    await teacherPublishes(other, other.tA, [other.a, other.b], 'Other teacher v1');
    const otherBefore = await snapshot(other.ch);
    expect(await remove(w.parent)).toBeNull(); // OBSERVED: allowed (pre-existing books -> chapters cascade)
    expect(await exists(w.parent)).toBe(false);
    expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE author_id = ${w.parent}`).length).toBe(0);
    expect(await snapshot(other.ch)).toBe(otherBefore); // no other author's content or history is touched
    expect(await exists(w.tA)).toBe(true); // the teachers of the deleted family are not deleted
  });

  it('TEACHER with content (published, a draft, or only a series after a discard): refused; content kept', async () => {
    const w = await world();
    await teacherPublishes(w, w.tA, [w.a, w.b], 'Teacher A v1');
    const before = await snapshot(w.ch);
    expect(await remove(w.tA)).toMatchObject({ code: '23503' }); // foreign key, ON DELETE NO ACTION
    expect(await snapshot(w.ch)).toBe(before);
    // Teacher B: a draft that is then discarded leaves only the series row (version counter, D2).
    const d = await draftOf(w.tB, w.ch, 'Teacher B draft');
    expect(await remove(w.tB)).toMatchObject({ code: '23503' });
    await sql`DELETE FROM chapter_concept_diagrams WHERE id = ${d}`;
    expect(await remove(w.tB)).toMatchObject({
      code: '23503',
      constraint_name: 'concept_diagram_series_author_id_fkey',
    });
    expect(await exists(w.tB)).toBe(true);
  });

  it('TEACHER who never wrote a diagram and has no audit history: deleted; no diagram row of anyone changes', async () => {
    const w = await world();
    await parentPublishes(w.parent, w.ch, 'Parent v1');
    await teacherPublishes(w, w.tA, [w.a], 'Teacher A v1');
    const before = await snapshot(w.ch);
    expect(await remove(w.tB)).toBeNull();
    expect(await snapshot(w.ch)).toBe(before);
  });

  it("STUDENT without audit history: only THAT student's publication rows go; versions, the other student and the parent's diagram stay", async () => {
    const w = await world();
    await parentPublishes(w.parent, w.ch, 'Parent v1');
    await teacherPublishes(w, w.tA, [w.a, w.b], 'Teacher A v1');
    await teacherPublishes(w, w.tA, [w.b], 'Teacher A v2'); // b now has history: v1 superseded, v2 current
    await teacherPublishes(w, w.tB, [w.a], 'Teacher B v1');
    const rowsOf = async (student: string) =>
      sql`SELECT author_id, version FROM concept_diagram_publications WHERE student_id = ${student} ORDER BY author_id, version`;
    const aBefore = JSON.stringify(await rowsOf(w.a));
    const versionsBefore = (
      await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch}`
    )[0]!.n;
    expect((await rowsOf(w.b)).length).toBe(2);
    expect(await remove(w.b)).toBeNull();
    expect((await rowsOf(w.b)).length).toBe(0); // b's current row and b's history
    expect(JSON.stringify(await rowsOf(w.a))).toBe(aBefore); // a keeps teacher A v1 and teacher B v1
    expect((await sql`SELECT count(*)::int AS n FROM chapter_concept_diagrams WHERE chapter_id = ${w.ch}`)[0]!.n).toBe(
      versionsBefore,
    );
    const reading = await readChapter(
      sql,
      { id: w.a, role: 'student' },
      { id: w.book, title: '', isOwner: false, chapters: [{ id: w.ch, title: 'Plants (sample)' }] },
      w.ch,
    );
    expect(reading!.parent?.version).toBe(1);
    expect(reading!.teachers.map((t) => t.version).sort()).toEqual([1, 1]);
  });
});

describe.skipIf(FILES.length === 0)(
  'RD-1 account lifecycle: the platform rule that already blocks hard deletes',
  () => {
    it('any account that appears in audit_events (as actor OR subject) cannot be hard-deleted: audit is append-only', async () => {
      const w = await world();
      // Through the application, so audit rows exist: the parent and both teachers as actors, the students as subjects.
      await startDraft(sql, w.parent, w.ch);
      await saveDraft(sql, w.parent, w.ch, content('Parent v1'));
      expect((await publish(sql, w.parent, w.ch)).ok).toBe(true);
      await startDraft(sql, w.tA, w.ch);
      await saveDraft(sql, w.tA, w.ch, content('Teacher A v1'));
      expect(await publish(sql, w.tA, w.ch)).toMatchObject({ ok: true, value: { recipients: 2 } });
      const before = await snapshot(w.ch);
      for (const [who, id] of [
        ['parent', w.parent],
        ['teacher', w.tA],
        ['student a', w.a],
        ['student b', w.b],
      ] as const) {
        expect(await audited(id), who).toBe(true);
        const e = await remove(id);
        expect(e, who).not.toBeNull();
        // Either the RD-1 guard / foreign key fires first, or the audit rule does; in every case: refused.
        expect(['23001', '23503', 'P0001'], `${who}: ${e!.code} ${e!.message}`).toContain(e!.code);
        expect(await exists(id), who).toBe(true);
      }
      // The student case is the pure audit rule (nothing in RD-1 would refuse a student):
      const s = await remove(w.a);
      expect(s).toMatchObject({ code: 'P0001' });
      expect(s!.message).toMatch(/audit_events is append-only/);
      expect(await snapshot(w.ch)).toBe(before);
    });
  },
);

describe.skipIf(FILES.length === 0)(
  "RD-1 account lifecycle: deactivation and unlinking (the application's only removal paths)",
  () => {
    it('deactivating the teacher, the parent or a student removes nothing; students keep their publications', async () => {
      const w = await world();
      await parentPublishes(w.parent, w.ch, 'Parent v1');
      await teacherPublishes(w, w.tA, [w.a, w.b], 'Teacher A v1');
      const before = await snapshot(w.ch);
      const view = { id: w.book, title: '', isOwner: false, chapters: [{ id: w.ch, title: 'Plants (sample)' }] };
      await sql`UPDATE accounts SET status = 'deactivated' WHERE id = ${w.tA}`;
      expect(await snapshot(w.ch)).toBe(before);
      expect(
        (await readChapter(sql, { id: w.a, role: 'student' }, view, w.ch))!.teachers.map((t) => t.version),
      ).toEqual([1]);
      expect(await startDraft(sql, w.tA, w.ch)).toMatchObject({ ok: false, error: 'not_found' }); // no authoring while deactivated
      await sql`UPDATE accounts SET status = 'deactivated' WHERE id IN (${w.parent}, ${w.b})`;
      expect(await snapshot(w.ch)).toBe(before);
      await sql`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE teacher_id = ${w.tA}`;
      expect(await snapshot(w.ch)).toBe(before);
    });

    it('the application never hard-deletes an account or a book; the ONLY chapter delete is an unfinished (incomplete) chapter', async () => {
      const root = path.resolve(__dirname, '../../src');
      const hits: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
            const text = await readFile(p, 'utf8');
            for (const m of text.matchAll(/DELETE\s+FROM\s+(?:public\.)?(accounts|books|book_chapters)\b[^`]*/gi)) {
              hits.push(`${path.relative(root, p)}: ${m[0].replace(/\s+/g, ' ').trim()}`);
            }
          }
        }
      };
      await walk(root);
      expect(hits).toEqual(['server/books.ts: DELETE FROM book_chapters WHERE id = ${chapterId} AND NOT complete']);
    });

    /**
     * FINDING L-1 (14 Nov 2026), recorded as OBSERVED behaviour, not as accepted behaviour. A parent may
     * keep a draft on an incomplete chapter (accepted decision). The existing upload flow deletes an
     * unfinished chapter when the parent discards it, and automatically when it is more than two hours
     * old and the parent starts another chapter. The chapter cascade then removes the parent's OWN draft
     * and its series (version counter). No other author can be affected: a teacher can only write on a
     * COMPLETE chapter, and the v7 guard refuses the delete if any teacher diagram exists. Whether the
     * parent's own draft should block or survive this is an open PO decision (readiness pack, L-1);
     * when it is decided this test changes with the code.
     */
    it("[FINDING L-1] discarding an unfinished chapter (by hand, or automatically after 2 hours) removes the parent's own draft on it", async () => {
      const { discardChapter, discardStaleChapters } = await import('@/server/books');
      for (const path_ of ['by hand', 'stale'] as const) {
        const w = await world();
        const [c] = await sql<{ id: string }[]>`
        INSERT INTO book_chapters (book_id, number, title, complete, created_at)
        VALUES (${w.book}, 2, 'Unfinished (sample)', false, now() - interval '3 hours') RETURNING id`;
        expect(await startDraft(sql, w.parent, c!.id)).toEqual({ ok: true, value: { version: 1 } });
        expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${c!.id}`).length).toBe(1);
        if (path_ === 'by hand') expect(await discardChapter(sql, w.parent, c!.id)).toEqual({ ok: true });
        else expect(await discardStaleChapters(sql, w.parent)).toBe(1);
        expect((await sql`SELECT 1 FROM book_chapters WHERE id = ${c!.id}`).length, path_).toBe(0);
        expect((await sql`SELECT 1 FROM chapter_concept_diagrams WHERE chapter_id = ${c!.id}`).length, path_).toBe(0); // OBSERVED
        expect((await sql`SELECT 1 FROM concept_diagram_series WHERE chapter_id = ${c!.id}`).length, path_).toBe(0); // OBSERVED
      }
    });

    /**
     * FINDING L-2 (14 Nov 2026), recorded as OBSERVED behaviour, not as accepted behaviour. The parent
     * can archive a single chapter (an existing action; there is no "restore chapter"). Nothing is
     * deleted, but a teacher's published diagram for that chapter is no longer shown to the students it
     * was published to, and the teacher can no longer open it. F-2 refuses a RE-SPLIT for a chapter in
     * use; the single-chapter archive has no such check. Whether it should is an open PO decision.
     */
    it("[FINDING L-2] archiving a chapter keeps every diagram row but hides a teacher's publication from its students", async () => {
      const { archiveChapter } = await import('@/server/books');
      const w = await world();
      await teacherPublishes(w, w.tA, [w.a, w.b], 'Teacher A v1');
      const before = await snapshot(w.ch);
      const { getBookForViewer } = await import('@/server/books');
      const seen = async () => {
        const book = await getBookForViewer(sql, w.a, w.book);
        return book ? ((await readChapter(sql, { id: w.a, role: 'student' }, book, w.ch))?.teachers.length ?? 0) : 0;
      };
      expect(await seen()).toBe(1);
      expect(await archiveChapter(sql, w.parent, w.ch)).toEqual({ ok: true }); // OBSERVED: allowed
      expect(await snapshot(w.ch)).toBe(before); // nothing deleted
      expect(await seen()).toBe(0); // OBSERVED: no longer readable by the student
      expect(await startDraft(sql, w.tA, w.ch)).toMatchObject({ ok: false, error: 'not_found' }); // nor by its author
    });
  },
);
