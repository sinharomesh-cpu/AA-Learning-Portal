'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  createAccount,
  createAdmin,
  decideProfileChange,
  decideTeacher,
  reopenAdminEnrolment,
  replaceLostAdminFactor,
  resendAdminInvite,
  setAccountActive,
  type AdminActor,
  type TeacherDecision,
  updateAccount,
  updateAdmin,
} from '@/server/admin';
import { db } from '@/server/db/client';
import { siteBaseUrl } from '@/server/requestInfo';
import { getRealSession } from '@/server/session';
import { decidePhoto } from '@/server/teacherPhotos';

/**
 * Admin actions (WP2-5b). The actor comes from the server-side session only, and must have
 * passed the security-code step; the functions in server/admin.ts check role, status and
 * permission again against the database.
 */
export interface AdminFormState {
  error?: string;
  notice?: string;
  fieldErrors?: Record<string, string>;
  values?: Record<string, string | string[]>;
}

const str = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === 'string' ? v : '';
};
const list = (fd: FormData, key: string) => fd.getAll(key).filter((v): v is string => typeof v === 'string');

async function actor(): Promise<string> {
  const real = await getRealSession();
  const s = real?.session;
  if (!s || (s.role !== 'superadmin' && s.role !== 'admin')) redirect('/sign-in');
  if (!s.mfaVerifiedAt) redirect('/security-check');
  return s.accountId;
}

/** The same actor with its session token, for the protected database functions (DB-ROLE-2). */
async function adminActor(): Promise<AdminActor> {
  const accountId = await actor();
  const real = await getRealSession();
  return { accountId, sessionToken: real!.token };
}

const NOT_ALLOWED: AdminFormState = { error: 'Your account is not allowed to do this.' };

// ------------------------------------------------------------------ Admins (board 66)

export async function createAdminAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const values = { name: str(fd, 'name'), email: str(fd, 'email'), permissions: list(fd, 'permissions') };
  const r = await createAdmin(db(), await adminActor(), { ...values, baseUrl: await siteBaseUrl() });
  if (r.ok) {
    revalidatePath('/admin/admins');
    return { notice: `Invitation sent to ${values.email.trim()}. They set a password, then a security code.` };
  }
  switch (r.reason) {
    case 'denied':
      return NOT_ALLOWED;
    case 'invalid_name':
      return { fieldErrors: { name: 'Enter a name.' }, values };
    case 'invalid_email':
      return { fieldErrors: { email: 'Enter a valid email address.' }, values };
    case 'email_taken':
      return { fieldErrors: { email: 'An account already uses this email.' }, values };
    case 'no_permissions':
      return { fieldErrors: { permissions: 'Tick at least one thing this admin can manage.' }, values };
  }
}

export async function updateAdminAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const actorId = await actor();
  const adminId = str(fd, 'adminId');
  if (str(fd, 'op') === 'resend') {
    const r = await resendAdminInvite(db(), actorId, adminId, await siteBaseUrl());
    return r.ok ? { notice: 'A new set-password link was sent.' } : NOT_ALLOWED;
  }
  if (str(fd, 'op') === 'replace_factor') {
    const r = await replaceLostAdminFactor(db(), await adminActor(), adminId, {
      code: str(fd, 'code'),
      method: str(fd, 'method'),
      reference: str(fd, 'reference'),
      reason: str(fd, 'reason'),
    });
    if (r.ok) {
      revalidatePath('/admin/admins');
      return {
        notice:
          'The authenticator was removed. They were signed out, their old recovery codes ended and they were emailed. They have 24 hours to set up a new one.',
      };
    }
    if (!('reason' in r) || r.reason === 'not_eligible') return NOT_ALLOWED;
    const msg: Record<string, string> = {
      code_wrong: 'Your security code was not right. Enter the current code from your own app.',
      verification_missing:
        'Record how you checked who they are (video call, in person or a call back) and a reference.',
      reason_missing: 'Give a reason of at least 20 characters.',
      replaced_recently: 'This admin had an authenticator replaced in the last 7 days. It cannot be done again yet.',
      no_confirmed_factor: 'This admin has no authenticator set up. Use "Open security-code set-up again" instead.',
    };
    return { error: msg[r.reason] ?? NOT_ALLOWED.error };
  }
  if (str(fd, 'op') === 'reopen') {
    const r = await reopenAdminEnrolment(db(), await adminActor(), adminId);
    if (!r.ok) return NOT_ALLOWED;
    revalidatePath('/admin/admins');
    return { notice: 'Security-code set-up is open again for 24 hours. They must sign in with their password first.' };
  }
  const r = await updateAdmin(db(), await adminActor(), adminId, {
    permissions: list(fd, 'permissions'),
    active: str(fd, 'active') === 'yes',
  });
  if (r.ok) {
    revalidatePath('/admin/admins');
    return { notice: 'Saved.' };
  }
  if (r.reason === 'no_permissions') return { error: 'Tick at least one area, or turn the admin off.' };
  return NOT_ALLOWED;
}

// ------------------------------------------------------------------ Accounts (M-27, M-28)

export async function createAccountAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const values = { role: str(fd, 'role'), name: str(fd, 'name'), email: str(fd, 'email') };
  const r = await createAccount(db(), await adminActor(), { ...values, baseUrl: await siteBaseUrl() });
  if (r.ok) redirect(`/admin/accounts/${r.accountId}?created=1`);
  switch (r.reason) {
    case 'denied':
      return NOT_ALLOWED;
    case 'invalid_role':
      return { fieldErrors: { role: 'Choose parent or teacher.' }, values };
    case 'invalid_name':
      return { fieldErrors: { name: 'Enter a name.' }, values };
    case 'invalid_email':
      return { fieldErrors: { email: 'Enter a valid email address.' }, values };
    case 'email_taken':
      return { fieldErrors: { email: 'An account already uses this email.' }, values };
  }
}

export async function updateAccountAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const accountId = str(fd, 'accountId');
  const values = { name: str(fd, 'name'), email: str(fd, 'email') };
  const r = await updateAccount(db(), await adminActor(), accountId, values);
  if (r.ok) {
    revalidatePath(`/admin/accounts/${accountId}`);
    return { notice: 'Changes saved and recorded in the audit log.' };
  }
  switch (r.reason) {
    case 'invalid_name':
      return { fieldErrors: { name: 'Enter a name.' }, values };
    case 'invalid_email':
      return { fieldErrors: { email: 'Enter a valid email address.' }, values };
    case 'email_taken':
      return { fieldErrors: { email: 'An account already uses this email.' }, values };
    case 'not_found':
      redirect('/admin/accounts');
    default:
      return NOT_ALLOWED;
  }
}

export async function setAccountActiveAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const accountId = str(fd, 'accountId');
  const active = str(fd, 'active') === 'yes';
  const r = await setAccountActive(db(), await adminActor(), accountId, { active, reason: str(fd, 'reason') });
  if (r.ok) {
    revalidatePath(`/admin/accounts/${accountId}`);
    revalidatePath('/admin/accounts');
    return { notice: active ? 'Account reactivated.' : 'Account deactivated. They were signed out everywhere.' };
  }
  if (r.reason === 'reason_required') return { fieldErrors: { reason: 'Write the reason (required).' } };
  if (r.reason === 'not_found') redirect('/admin/accounts');
  return NOT_ALLOWED;
}

// ------------------------------------------------------------------ Teacher approvals (M-29)

export async function decideTeacherAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const decision = str(fd, 'decision') as TeacherDecision;
  if (!['approve', 'reject', 'changes'].includes(decision)) return { error: 'Choose a decision.' };
  const r = await decideTeacher(db(), await adminActor(), str(fd, 'teacherId'), {
    decision,
    note: str(fd, 'note'),
    baseUrl: await siteBaseUrl(),
  });
  if (r.ok) {
    revalidatePath('/admin');
    redirect(`/admin/approvals?done=${decision}`);
  }
  if (r.reason === 'note_required') return { fieldErrors: { note: 'Write a short decision note (required).' } };
  if (r.reason === 'not_found') return { error: 'This teacher has already been decided or is no longer waiting.' };
  if (r.reason === 'not_ready') {
    return { error: 'This teacher has not sent their profile yet, so it cannot be approved or sent back for changes.' };
  }
  return NOT_ALLOWED;
}

/** OC-73: accept or decline an approved teacher's subject/grade change. */
export async function decideProfileChangeAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const actorId = await actor();
  const decision = str(fd, 'decision');
  if (decision !== 'approve' && decision !== 'decline') return { error: 'Choose a decision.' };
  const r = await decideProfileChange(db(), actorId, str(fd, 'teacherId'), {
    decision,
    note: str(fd, 'note'),
    baseUrl: await siteBaseUrl(),
  });
  if (r.ok) {
    revalidatePath('/admin');
    redirect(`/admin/approvals?done=change_${decision}`);
  }
  if (r.reason === 'note_required') return { fieldErrors: { note: 'Write a short decision note (required).' } };
  if (r.reason === 'not_found') return { error: 'This change has already been decided or was withdrawn.' };
  if (r.reason === 'busy') {
    return {
      error:
        'Another change for this teacher was being saved at the same moment, so this decision was not recorded. Please try again.',
    };
  }
  return NOT_ALLOWED;
}

/** PR-D1b: approve or decline a teacher photo (OC-85). A decline needs a note for the teacher. */
export async function decidePhotoAction(_prev: AdminFormState, fd: FormData): Promise<AdminFormState> {
  const actorId = await actor();
  const decision = str(fd, 'decision');
  if (decision !== 'approve' && decision !== 'decline') return { error: 'Choose a decision.' };
  const r = await decidePhoto(db(), actorId, str(fd, 'photoId'), decision, str(fd, 'note'));
  if (r.ok) {
    revalidatePath('/admin');
    redirect(`/admin/approvals?done=photo_${decision}`);
  }
  if (r.reason === 'note_required')
    return { fieldErrors: { note: 'Tell the teacher why, so they can choose another photo.' } };
  if (r.reason === 'note_too_long') return { fieldErrors: { note: 'Keep the note under 500 characters.' } };
  if (r.reason === 'not_found') return { error: 'This photo has already been decided or was replaced.' };
  return NOT_ALLOWED;
}
