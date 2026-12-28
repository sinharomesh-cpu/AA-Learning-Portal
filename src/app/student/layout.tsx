import type { ReactNode } from 'react';
import { StudentShell } from '@/components/shell/StudentShell';
import { triggerSignedInMaintenance } from '@/server/notifications/pageLoad';
import { shellNotifications } from '@/server/notifications/view';
import { getViewer } from '@/server/session';

/**
 * Shows the student shell only to a signed-in student. This is presentation only: each
 * page performs its own server-side role check before loading data (see server/authz.ts).
 */
export default async function StudentLayout({ children }: { children: ReactNode }) {
  const viewer = await getViewer();
  if (viewer?.role !== 'student') return <>{children}</>;
  // Performance (27 Dec 2026): both steps run together.
  const [, notifications] = await Promise.all([triggerSignedInMaintenance(), shellNotifications()]);
  return (
    <StudentShell displayName={viewer.displayName} initial={viewer.initial} notifications={notifications}>
      {children}
    </StudentShell>
  );
}
