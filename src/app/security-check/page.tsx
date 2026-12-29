import type { Metadata } from 'next';
import { HEAD, SHELL } from '@/components/ui/styles';
import { redirect } from 'next/navigation';
import { Wordmark } from '@/components/Wordmark';
import { enrolmentState, mfaState, pendingEnrolment, startEnrolment, type EnrolState } from '@/server/auth/mfa';
import { signOut } from '@/app/sign-in/actions';
import { db } from '@/server/db/client';
import { getRealSession } from '@/server/session';
import { EnrolForm, VerifyForm } from '../admin/security/SecurityForms';

export const metadata: Metadata = { title: 'Confirm it’s you', robots: { index: false } };
export const dynamic = 'force-dynamic';

/**
 * M-26 second-factor step after the password (OC-50). The first time, the Super Admin sets up
 * the authenticator app here and receives the recovery codes; afterwards they type the code.
 */
const CLOSED: Partial<Record<EnrolState, string>> = {
  not_fresh:
    'For your security, set-up must start right after you sign in with your password. Sign out and sign in again.',
  expired: 'Your 24-hour set-up time has ended. Ask the Super Admin to open it again.',
  used: 'Your set-up time has been used. Ask the Super Admin to open it again.',
  no_window: 'Security-code set-up is not open for your account. Ask the Super Admin to open it.',
};

export default async function AdminVerifyPage() {
  const real = await getRealSession();
  if (!real || (real.session.role !== 'superadmin' && real.session.role !== 'admin')) redirect('/sign-in');
  if (real.session.mfaVerifiedAt) redirect('/admin');
  const sql = db();
  const { enrolled } = await mfaState(sql, real.session.accountId);
  const [account] = await sql<
    Array<{ email: string }>
  >`SELECT email FROM accounts WHERE id = ${real.session.accountId}`;
  // R-3 (PO-22): set-up is possible only in an open window, right after a password sign-in.
  const state: EnrolState = enrolled ? 'enrolled' : await enrolmentState(sql, real.token);
  const enrolment =
    state !== 'open'
      ? null
      : ((await pendingEnrolment(sql, {
          id: real.session.accountId,
          email: account!.email,
          sessionToken: real.token,
        })) ??
        (await startEnrolment(sql, { id: real.session.accountId, email: account!.email, sessionToken: real.token })));
  const closed = !enrolled && !enrolment ? (CLOSED[state] ?? CLOSED.no_window) : null;
  return (
    <main className="mx-auto flex max-w-[600px] flex-col gap-6 px-4 py-10">
      <Wordmark size={28} />
      <section className={SHELL}>
        <div className={HEAD}>
          <h1 id="page-title" className="font-headline text-[28px] font-bold leading-9">
            {enrolled ? 'Confirm it’s you' : 'Set up your security code'}
          </h1>
        </div>
        <div className="flex flex-col gap-4 px-5 py-5 sm:px-6">
          <p className="text-sm leading-5 text-on-surface-variant">
            {enrolled
              ? 'Enter the 6-digit code from your authenticator.'
              : 'AA Pro admins sign in with a password and a code from a phone app. This takes about two minutes.'}
          </p>
          {enrolment ? (
            <EnrolForm qrSvg={enrolment.qrSvg} secret={enrolment.secret} uri={enrolment.uri} />
          ) : closed ? (
            <div className="flex flex-col gap-4" data-testid="setup-closed">
              <p className="text-[15px]" role="status">
                {closed}
              </p>
              <form action={signOut}>
                <button
                  type="submit"
                  className="min-h-12 rounded-full border-2 border-outline px-5 text-[15px] font-bold"
                >
                  Sign out
                </button>
              </form>
            </div>
          ) : (
            <VerifyForm />
          )}
        </div>
      </section>
    </main>
  );
}
