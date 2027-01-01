import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stagePiece } from '@/server/files/pieces';
import { allowMeetingLinks, stopMeetingLinks } from '@/server/meetingLinks';
import {
  acceptLinkRequest,
  addTeacher,
  declineLinkRequest,
  expireLinkRequests,
  listLinkRequests,
  removeTeacher,
  resendLinkRequest,
  updateTeacherLinks,
  withdrawLinkRequest,
} from '@/server/teacherLinks';
import { shareNewResource, shareWithMore, unshareResource } from '@/server/teacherResources';
import { activeLink, createAdult, createChild, testDb, uniq, userActor } from './helpers';

/**
 * R-9 Option A (PO decision 1 Jan 2027) through the application: every relationship change writes its business audit
 * row in the protected database function, one row per link, permission or share, and the application no longer
 * writes a copy. Checks the rows a whole application action leaves (event type, count, actor, subject, context), that
 * nothing is written twice, that the database takes the actor from the session and not from the application, and
 * that a failed audit insert rolls the whole action back (no link, email or notification left) and a retry writes
 * each row once.
 */
const sql = testDb();
const BASE = 'http://aa.test';
const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');

beforeAll(() => {
  process.env.AUTH_SECRET = randomBytes(32).toString('hex');
});
afterAll(() => sql.end());

type Row = {
  event_type: string;
  outcome: string;
  actor_id: string | null;
  subject_id: string | null;
  details: Record<string, unknown>;
};
const FAMILIES = `event_type LIKE 'LINK_%' OR event_type LIKE 'TEACHER_LINK_%' OR event_type LIKE 'MEETING_LINKS_%'
                  OR event_type LIKE 'RESOURCE_%'`;
/** Business rows (the four families) that mention any of these accounts, oldest first. */
const rowsFor = (ids: string[]) =>
  sql<Row[]>`
    SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events
    WHERE (actor_id = ANY(${ids}::uuid[]) OR subject_id = ANY(${ids}::uuid[])) AND (${sql.unsafe(FAMILIES)})
    ORDER BY id`;
const types = (rows: Row[]) => rows.map((r) => r.event_type);

async function teacher(subjects = ['maths', 'science']) {
  const [row] = await sql<{ id: string; email: string }[]>`
    INSERT INTO accounts (role, status, email, display_name, password_hash)
    VALUES ('teacher', 'active', ${`t-${uniq()}@example.com`}, 'Teacher A. Rao', 'x') RETURNING id, email`;
  const owner = await createAdult(sql, 'superadmin');
  await sql`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
            VALUES (${row!.id}, 'self_registered', 'approved', ${subjects}, ${[4, 5]}, ${owner}, now())`;
  return row!;
}

/** A parent with three children, each studying maths and science. */
async function family3() {
  const parent = await createAdult(sql, 'parent');
  const kids = [await createChild(sql, parent), await createChild(sql, parent), await createChild(sql, parent)];
  await sql`UPDATE student_profiles SET subjects = ${['maths', 'science']} WHERE account_id = ANY(${kids}::uuid[])`;
  return { parent, kids };
}

describe('R-9 through the application: one business row per relationship row, no copies', () => {
  it('R9-APP-01 one request for three children writes three LINK_REQUEST_SENT rows (was one row, children: 3)', async () => {
    const f = await family3();
    const t = await teacher();
    const r = await addTeacher(sql, await userActor(sql, f.parent), {
      name: 'Rao',
      email: t.email,
      children: f.kids.map((childId) => ({ childId, subjects: ['maths'] })),
      baseUrl: BASE,
    });
    expect(r).toMatchObject({ ok: true, outcome: 'sent' });
    const links = await sql<{ id: string; student_id: string }[]>`
      SELECT id, student_id FROM teacher_student_links WHERE teacher_id = ${t.id} ORDER BY id`;
    expect(links).toHaveLength(3);
    const rows = await rowsFor([f.parent, t.id]);
    expect(types(rows)).toEqual(['LINK_REQUEST_SENT', 'LINK_REQUEST_SENT', 'LINK_REQUEST_SENT']);
    for (const row of rows) {
      expect(row).toMatchObject({
        outcome: 'success',
        actor_id: f.parent,
        subject_id: t.id,
        details: { status: 'requested', newAccount: false },
      });
    }
    expect(rows.map((x) => x.details.request).sort()).toEqual(links.map((l) => l.id).sort());
  });

  it('R9-APP-02 accept, decline, withdraw, resend and expiry: each writes exactly its one row', async () => {
    const f = await family3();
    const t = await teacher();
    const parent = await userActor(sql, f.parent);
    await addTeacher(sql, parent, {
      name: 'Rao',
      email: t.email,
      children: f.kids.map((childId) => ({ childId, subjects: ['science'] })),
      baseUrl: BASE,
    });
    const before = (await rowsFor([f.parent, t.id])).length;
    const [a, b, c] = await sql<{ id: string; student_id: string }[]>`
      SELECT id, student_id FROM teacher_student_links WHERE teacher_id = ${t.id} ORDER BY student_id`;
    const tt = await userActor(sql, t.id);
    expect(await acceptLinkRequest(sql, tt, a!.id, BASE)).toMatchObject({ ok: true });
    expect(await declineLinkRequest(sql, tt, b!.id, { reason: 'no_time', note: 'Full term' }, BASE)).toEqual({
      ok: true,
    });
    expect(await withdrawLinkRequest(sql, parent, c!.id)).toEqual({ ok: true });
    const again = await resendLinkRequest(sql, parent, c!.id, BASE);
    expect(again).toMatchObject({ ok: true, outcome: 'sent' });
    await sql`UPDATE teacher_student_links SET requested_at = now() - interval '20 days',
                expires_at = now() - interval '1 minute'
              WHERE teacher_id = ${t.id} AND status = 'requested'`;
    expect(await expireLinkRequests(sql, new Date(), { teacherId: t.id })).toBe(1);
    const rows = (await rowsFor([f.parent, t.id, ...f.kids])).slice(before);
    expect(types(rows)).toEqual([
      'LINK_REQUEST_ACCEPTED',
      'LINK_REQUEST_DECLINED',
      'LINK_REQUEST_WITHDRAWN',
      'LINK_REQUEST_SENT',
      'LINK_REQUEST_EXPIRED',
    ]);
    expect(rows[0]).toMatchObject({ actor_id: t.id, subject_id: a!.student_id, details: { request: a!.id } });
    expect(rows[1]).toEqual({
      event_type: 'LINK_REQUEST_DECLINED',
      outcome: 'success',
      actor_id: t.id,
      subject_id: b!.student_id,
      details: { request: b!.id, reason: 'no_time' },
    });
    expect(rows[2]).toMatchObject({ actor_id: f.parent, subject_id: t.id, details: { request: c!.id } });
    expect(rows[3]).toMatchObject({ actor_id: f.parent, details: { again: true, status: 'requested' } });
    expect(rows[4]).toMatchObject({ actor_id: null, subject_id: t.id });
    expect(JSON.stringify(rows)).not.toContain('Full term'); // FR-038.12
  });

  it('R9-APP-03 changing children and subjects: one row per link changed, removed or requested; no summary row', async () => {
    const f = await family3();
    const t = await teacher();
    for (const k of f.kids.slice(0, 2))
      await activeLink(sql, { teacher: t.id, child: k, parent: f.parent, subjects: ['maths'] });
    const before = (await rowsFor([f.parent, t.id])).length;
    const r = await updateTeacherLinks(sql, await userActor(sql, f.parent), t.id, [
      { childId: f.kids[0]!, subjects: ['maths', 'science'] }, // changed
      // kids[1] left out: removed
      { childId: f.kids[2]!, subjects: ['science'] }, // new request
    ]);
    expect(r).toEqual({ ok: true, removed: false, requested: 1 });
    const rows = (await rowsFor([f.parent, t.id])).slice(before);
    expect(types(rows).sort()).toEqual(['LINK_REQUEST_SENT', 'TEACHER_LINK_CHANGED', 'TEACHER_LINK_REMOVED']);
    expect(rows.find((x) => x.event_type === 'TEACHER_LINK_CHANGED')).toMatchObject({
      actor_id: f.parent,
      details: { subjects: 'maths,science', removed: '' },
    });
    expect(rows.find((x) => x.event_type === 'LINK_REQUEST_SENT')?.details).toMatchObject({ from: 'change' });
    // Saving the same choice again changes nothing and writes nothing.
    const mid = (await rowsFor([f.parent, t.id])).length;
    await updateTeacherLinks(sql, await userActor(sql, f.parent), t.id, [
      { childId: f.kids[0]!, subjects: ['science', 'maths'] },
      { childId: f.kids[2]!, subjects: ['science'] },
    ]);
    expect((await rowsFor([f.parent, t.id])).length).toBe(mid);
    // Removing the teacher: one TEACHER_LINK_REMOVED (active) and one LINK_REQUEST_WITHDRAWN (waiting request).
    expect(await removeTeacher(sql, await userActor(sql, f.parent), t.id)).toEqual({ ok: true });
    expect(types((await rowsFor([f.parent, t.id])).slice(mid)).sort()).toEqual([
      'LINK_REQUEST_WITHDRAWN',
      'TEACHER_LINK_REMOVED',
    ]);
  });

  it('R9-APP-04 meeting permissions and shares: one row per permission and per student shared; repeats write nothing', async () => {
    const f = await family3();
    const t = await teacher();
    for (const k of f.kids) await activeLink(sql, { teacher: t.id, child: k, parent: f.parent, subjects: ['science'] });
    const parent = await userActor(sql, f.parent);
    expect(await allowMeetingLinks(sql, parent, t.id, f.kids[0]!)).toEqual({ ok: true });
    expect(await allowMeetingLinks(sql, parent, t.id, f.kids[0]!)).toEqual({ ok: true }); // already allowed
    expect(await stopMeetingLinks(sql, parent, t.id, f.kids[0]!)).toEqual({ ok: true });
    expect(await stopMeetingLinks(sql, parent, t.id, f.kids[0]!)).toEqual({ ok: true }); // nothing to stop
    const tt = await userActor(sql, t.id);
    const uploadId = randomUUID();
    const staged = await stagePiece(sql, t.id, { uploadId, part: 0, total: 1, fileName: 'Leaf.pdf', bytes: pdf });
    if (!staged.ok) throw new Error(staged.reason);
    const shared = await shareNewResource(sql, tt, {
      uploadId,
      title: 'Leaf worksheet',
      subject: 'science',
      studentIds: f.kids.slice(0, 2),
    });
    if (!shared.ok) throw new Error(shared.reason);
    expect(await shareWithMore(sql, tt, shared.resourceId, f.kids)).toEqual({ ok: true }); // only kids[2] is new
    expect(await unshareResource(sql, tt, shared.resourceId, f.kids[1]!)).toEqual({ ok: true });
    expect(await unshareResource(sql, tt, shared.resourceId, f.kids[1]!)).toEqual({ ok: false, reason: 'not_found' });
    const rows = await sql<Row[]>`
      SELECT event_type, outcome, actor_id, subject_id, details FROM audit_events
      WHERE (actor_id = ${f.parent} AND event_type LIKE 'MEETING_LINKS_%')
         OR (actor_id = ${t.id} AND event_type IN ('RESOURCE_SHARED', 'RESOURCE_UNSHARED'))
      ORDER BY id`;
    expect(types(rows)).toEqual([
      'MEETING_LINKS_ALLOWED',
      'MEETING_LINKS_STOPPED',
      'RESOURCE_SHARED',
      'RESOURCE_SHARED',
      'RESOURCE_SHARED',
      'RESOURCE_UNSHARED',
    ]);
    expect(
      rows
        .filter((x) => x.event_type === 'RESOURCE_SHARED')
        .map((x) => x.subject_id)
        .sort(),
    ).toEqual([...f.kids].sort());
    for (const x of rows.filter((r) => r.event_type === 'RESOURCE_SHARED'))
      expect(x.details).toMatchObject({ resourceId: shared.resourceId, subject: 'science' });
    expect(rows[0]).toMatchObject({ actor_id: f.parent, subject_id: f.kids[0] });
  });
});

describe('R-9 through the application: identity and transaction integrity', () => {
  it('R9-APP-05 the actor comes from the session token, never from the id the application holds', async () => {
    const a = await family3();
    const b = await family3();
    const t = await teacher();
    // The application's own checks run for parent A, but the token is parent B's session: the database refuses.
    const forged = { accountId: a.parent, sessionToken: (await userActor(sql, b.parent)).sessionToken };
    await expect(
      addTeacher(sql, forged, {
        name: 'Rao',
        email: t.email,
        children: [{ childId: a.kids[0]!, subjects: ['maths'] }],
        baseUrl: BASE,
      }),
    ).rejects.toMatchObject({ code: '42501' });
    expect(await sql`SELECT 1 FROM teacher_student_links WHERE teacher_id = ${t.id}`).toHaveLength(0);
    expect(await rowsFor([a.parent, b.parent, t.id])).toEqual([]);
    // A token of no session never acts either.
    await expect(
      addTeacher(
        sql,
        { accountId: a.parent, sessionToken: randomBytes(32).toString('base64url') },
        {
          name: 'Rao',
          email: t.email,
          children: [{ childId: a.kids[0]!, subjects: ['maths'] }],
          baseUrl: BASE,
        },
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('R9-APP-06 a failed audit insert rolls the whole action back (no link, email or notification); the retry writes once', async () => {
    const f = await family3();
    const t = await teacher();
    await sql.unsafe(`
      CREATE FUNCTION public.zz_r9_refuse() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.event_type = 'LINK_REQUEST_SENT' AND EXISTS (SELECT 1 FROM public.zz_r9_fail WHERE subject = NEW.subject_id)
        THEN RAISE EXCEPTION 'audit refused (test)'; END IF;
        RETURN NEW;
      END $f$;
      CREATE TABLE public.zz_r9_fail (subject uuid);
      CREATE TRIGGER zz_r9_refuse BEFORE INSERT ON public.audit_events FOR EACH ROW EXECUTE FUNCTION public.zz_r9_refuse();`);
    const effects = async () =>
      (
        await sql<[{ links: number; mails: number; notes: number; rows: number }]>`
          SELECT (SELECT count(*)::int FROM teacher_student_links WHERE teacher_id = ${t.id}) AS links,
                 (SELECT count(*)::int FROM email_outbox WHERE to_address = ${t.email}) AS mails,
                 (SELECT count(*)::int FROM notifications WHERE recipient_id = ${t.id}) AS notes,
                 (SELECT count(*)::int FROM audit_events WHERE subject_id = ${t.id} AND event_type = 'LINK_REQUEST_SENT') AS rows`
      )[0];
    try {
      const actor = await userActor(sql, f.parent);
      await sql`INSERT INTO zz_r9_fail VALUES (${t.id})`;
      await expect(
        addTeacher(sql, actor, {
          name: 'Rao',
          email: t.email,
          children: f.kids.map((childId) => ({ childId, subjects: ['maths'] })),
          baseUrl: BASE,
        }),
      ).rejects.toThrow(/audit refused/);
      expect(await effects()).toEqual({ links: 0, mails: 0, notes: 0, rows: 0 });
      await sql`DELETE FROM zz_r9_fail`;
      const ok = await addTeacher(sql, actor, {
        name: 'Rao',
        email: t.email,
        children: f.kids.map((childId) => ({ childId, subjects: ['maths'] })),
        baseUrl: BASE,
      });
      expect(ok).toMatchObject({ ok: true });
      expect(await effects()).toEqual({ links: 3, mails: 1, notes: 3, rows: 3 });
      // Asking again for the same children changes nothing and writes nothing (FR-038.8 "already").
      expect(
        await addTeacher(sql, actor, {
          name: 'Rao',
          email: t.email,
          children: f.kids.map((childId) => ({ childId, subjects: ['maths'] })),
          baseUrl: BASE,
        }),
      ).toMatchObject({ ok: false, reason: 'already' });
      expect(await effects()).toEqual({ links: 3, mails: 1, notes: 3, rows: 3 });
    } finally {
      await sql.unsafe(`DROP TRIGGER IF EXISTS zz_r9_refuse ON public.audit_events;
                        DROP FUNCTION IF EXISTS public.zz_r9_refuse(); DROP TABLE IF EXISTS public.zz_r9_fail;`);
    }
  });

  it('R9-APP-07 the listed teacher still sees the requests exactly once', async () => {
    const f = await family3();
    const t = await teacher();
    await addTeacher(sql, await userActor(sql, f.parent), {
      name: 'Rao',
      email: t.email,
      children: f.kids.map((childId) => ({ childId, subjects: ['maths'] })),
      baseUrl: BASE,
    });
    expect(await listLinkRequests(sql, t.id)).toHaveLength(3);
  });
});
