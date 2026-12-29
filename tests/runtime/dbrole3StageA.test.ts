import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { migrate } from '../../scripts/db-migrate.mjs';
import { applyF2IfOn } from './harnessDb';

/**
 * DB-ROLE-3 Stage A (PROPOSED, not approved): column-level grants and identity triggers on the
 * authorisation-relationship tables. Own throw-away database; statements under test run on a real
 * aa_runtime login. Stage A needs no application change; the full runtime run proves that.
 * What Stage A does NOT close (B-1, B-3: the runtime chooses the acting parent or teacher) is
 * asserted too, so the gap stays visible until Stage B (protected functions) is approved.
 */
const require = createRequire(import.meta.url);
const pg = require(require.resolve('postgres')) as typeof import('postgres');
type Pg = ReturnType<typeof pg>;

let owner: Pg;
let rt: Pg;
let admin: Pg;
let dbName: string;
const uniq = () => randomBytes(4).toString('hex');
const code = async (p: PromiseLike<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

async function family() {
  const [{ id: parent }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, email, display_name) VALUES ('parent', 'active', ${`p-${uniq()}@example.com`}, 'P') RETURNING id`;
  const [{ id: child }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, username, display_name) VALUES ('student', 'active', ${`kid${uniq()}-1234`}, 'C') RETURNING id`;
  await owner`INSERT INTO student_profiles (account_id, grade, subjects) VALUES (${child}, 5, ${['maths', 'science']})`;
  await owner`INSERT INTO guardian_links (parent_id, student_id) VALUES (${parent}, ${child})`;
  return { parent: parent!, child: child! };
}
async function teacher() {
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO accounts (role, status, email, display_name, password_hash)
    VALUES ('teacher', 'active', ${`t-${uniq()}@example.com`}, 'T', 'x') RETURNING id`;
  const [{ id: sa }] = await owner<[{ id: string }]>`SELECT id FROM accounts WHERE role = 'superadmin'`;
  await owner`INSERT INTO teacher_profiles (account_id, origin, approval_status, subjects, grades, decided_by, decided_at)
              VALUES (${id}, 'self_registered', 'approved', ${['maths', 'science']}, ${[4, 5]}, ${sa}, now())`;
  return id!;
}
async function link(t: string, f: { parent: string; child: string }) {
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO teacher_student_links (teacher_id, student_id, created_by_parent_id, source, status, subjects, requested_at, expires_at)
    VALUES (${t}, ${f.child}, ${f.parent}, 'parent_added', 'requested', ${['maths']}, now(), now() + interval '14 days') RETURNING id`;
  await owner`UPDATE teacher_student_links SET status = 'active', answered_at = now() WHERE id = ${id}`;
  return id!;
}
async function share(t: string, child: string) {
  const [{ id: file }] = await owner<[{ id: string }]>`
    INSERT INTO stored_files (owner_id, purpose, media_type, byte_size, sha256, file_name, body)
    VALUES (${t}, 'teacher_resource', 'application/pdf', 5, ${Buffer.alloc(32)}, 'x.pdf', ${Buffer.from('%PDF-')}) RETURNING id`;
  const [{ id: res }] = await owner<[{ id: string }]>`
    INSERT INTO teacher_resources (teacher_id, file_id, title, subject) VALUES (${t}, ${file}, 'Notes', 'maths') RETURNING id`;
  const [{ id }] = await owner<[{ id: string }]>`
    INSERT INTO resource_shares (resource_id, student_id) VALUES (${res}, ${child}) RETURNING id`;
  return { share: id!, resource: res! };
}

beforeAll(async () => {
  const base = new URL(inject('databaseUrl'));
  admin = pg(base.toString(), { max: 1, onnotice: () => {} });
  dbName = `aa_dbrole3_${uniq()}`;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  owner = pg(u.toString(), { max: 2, onnotice: () => {} });
  await migrate(owner);
  await applyF2IfOn(owner, dbName); // F-2 coverage run (AA_RUNTIME_F2=on)
  await owner.unsafe(await readFile('db/drafts/dbrole3_stageA_triggers.PROPOSED.sql', 'utf8'));
  await owner.unsafe(await readFile('db/drafts/dbrole3_stageA_grants.PROPOSED.sql', 'utf8'));
  await owner`INSERT INTO accounts (role, status, email, display_name) VALUES ('superadmin', 'active', 'owner@example.com', 'O')`;
  const r = new URL(u);
  r.username = 'aa_runtime';
  r.password = process.env.AA_RUNTIME_PASSWORD ?? '';
  rt = pg(r.toString(), { max: 2, onnotice: () => {} });
}, 120_000);

afterAll(async () => {
  await rt?.end();
  await owner?.end();
  await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin?.end();
});

describe('DB-ROLE-3 Stage A negative: identity of an authorisation relationship cannot be rewritten (N3)', () => {
  it('N3-01 B-4: a live resource share cannot be moved to an unlinked child or another resource', async () => {
    const f = await family();
    const other = await family();
    const t = await teacher();
    await link(t, f);
    const s = await share(t, f.child);
    expect(await code(rt`UPDATE resource_shares SET student_id = ${other.child} WHERE id = ${s.share}`)).toBe('42501');
    const t2 = await teacher();
    await link(t2, f);
    const s2 = await share(t2, f.child);
    expect(await code(rt`UPDATE resource_shares SET resource_id = ${s2.resource} WHERE id = ${s.share}`)).toBe('42501');
    // Defence in depth: even with full privileges (the owner), the identity trigger refuses the move.
    expect(await code(owner`UPDATE resource_shares SET student_id = ${other.child} WHERE id = ${s.share}`)).toBe(
      '23514',
    );
  });

  it('N3-02 a teacher link cannot change teacher, child, parent or origin', async () => {
    const f = await family();
    const t = await teacher();
    const t2 = await teacher();
    const id = await link(t, f);
    for (const set of [
      `teacher_id = '${t2}'`,
      `student_id = '${f.child}'`,
      `created_by_parent_id = '${f.parent}'`,
      "source = 'booking'",
    ]) {
      expect(await code(rt.unsafe(`UPDATE teacher_student_links SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
    }
    expect(await code(owner`UPDATE teacher_student_links SET teacher_id = ${t2} WHERE id = ${id}`)).toBe('23514');
  });

  it('N3-03 a meeting-link permission cannot be re-pointed or re-dated', async () => {
    const f = await family();
    const t = await teacher();
    await link(t, f);
    const [{ id }] = await owner<[{ id: string }]>`
      INSERT INTO meeting_link_permissions (teacher_id, student_id, granted_by) VALUES (${t}, ${f.child}, ${f.parent}) RETURNING id`;
    for (const set of [
      `teacher_id = '${t}'`,
      `student_id = '${f.child}'`,
      `granted_by = '${f.parent}'`,
      'granted_at = now()',
      'withdrawn_at = NULL',
    ]) {
      expect(await code(rt.unsafe(`UPDATE meeting_link_permissions SET ${set} WHERE id = $1`, [id])), set).toBe(
        '42501',
      );
    }
  });

  it('N3-04 sign-in throttle: unchanged in Stage A (documented residual B-5)', async () => {
    expect(await code(rt`SELECT count(*) FROM sign_in_throttle`)).toBe('ok');
    expect(await code(rt`DELETE FROM sign_in_throttle WHERE kind = 'ip'`)).toBe('ok'); // B-5: still possible; Stage B
  });
});

describe('DB-ROLE-3 Stage A positive: what the application does still works (P3)', () => {
  it('P3-01 unsharing, withdrawing a meeting permission, and the link lifecycle columns', async () => {
    const f = await family();
    const t = await teacher();
    const l = await link(t, f);
    const s = await share(t, f.child);
    expect(await code(rt`UPDATE resource_shares SET unshared_at = now() WHERE id = ${s.share}`)).toBe('ok');
    const [{ id }] = await owner<[{ id: string }]>`
      INSERT INTO meeting_link_permissions (teacher_id, student_id, granted_by) VALUES (${t}, ${f.child}, ${f.parent}) RETURNING id`;
    expect(
      await code(
        rt`UPDATE meeting_link_permissions SET withdrawn_how = 'parent', withdrawn_by = ${f.parent} WHERE id = ${id}`,
      ),
    ).toBe('ok');
    expect(await code(rt`UPDATE teacher_student_links SET subjects = ${['maths']} WHERE id = ${l}`)).toBe('ok');
    expect(
      await code(rt`UPDATE teacher_student_links SET status = 'removed', removed_at = now() WHERE id = ${l}`),
    ).toBe('ok');
  });
});

describe('DB-ROLE-3: gaps Stage A does not close (stay visible until Stage B)', () => {
  it('G3-B1 the runtime can still create a request and activate it for any guardian and active teacher', async () => {
    const f = await family();
    const t = await teacher();
    const [{ id }] = await rt<[{ id: string }]>`
      INSERT INTO teacher_student_links (teacher_id, student_id, created_by_parent_id, source, status, subjects, requested_at, expires_at)
      VALUES (${t}, ${f.child}, ${f.parent}, 'parent_added', 'requested', ${['maths']}, now(), now() + interval '14 days') RETURNING id`;
    expect(
      await code(rt`UPDATE teacher_student_links SET status = 'active', answered_at = now() WHERE id = ${id}`),
    ).toBe('ok');
  });

  it('G3-B3 the runtime can still grant a meeting-link permission naming the guardian', async () => {
    const f = await family();
    const t = await teacher();
    await link(t, f);
    expect(
      await code(
        rt`INSERT INTO meeting_link_permissions (teacher_id, student_id, granted_by) VALUES (${t}, ${f.child}, ${f.parent})`,
      ),
    ).toBe('ok');
  });
});
