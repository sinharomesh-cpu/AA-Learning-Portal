import type { ReactNode } from 'react';
import { AdultShell } from '@/components/shell/AdultShell';
import { PARENT_DIAGRAMS_ITEM, PARENT_MENU } from '@/config/menus';
import { conceptDiagramsOffered } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { triggerSignedInMaintenance } from '@/server/notifications/pageLoad';
import { shellNotifications } from '@/server/notifications/view';
import { getViewer } from '@/server/session';

/** Presentation only; each page performs its own server-side role check (server/authz.ts). */
export default async function ParentLayout({ children }: { children: ReactNode }) {
  const viewer = await getViewer();
  if (viewer?.role !== 'parent') return <>{children}</>;
  // Performance (27 Dec 2026): the three independent steps run together, not one after another.
  // RD-1: the Concept diagrams item appears exactly when the Teacher's does: only where the
  // feature's schema is installed and matches, never in the sample preview. After Content repository.
  const [, diagrams, notifications] = await Promise.all([
    triggerSignedInMaintenance(),
    !isDemoMode() && conceptDiagramsOffered(db()),
    shellNotifications(),
  ]);
  const menu = diagrams
    ? PARENT_MENU.flatMap((m) => (m.href === '/parent/content' ? [m, PARENT_DIAGRAMS_ITEM] : [m]))
    : PARENT_MENU;
  return (
    <AdultShell
      role="parent"
      menu={menu}
      displayName={viewer.displayName}
      initial={viewer.initial}
      notifications={notifications}
    >
      {children}
    </AdultShell>
  );
}
