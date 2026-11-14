import type { ReactNode } from 'react';
import { AdultShell } from '@/components/shell/AdultShell';
import { ADMIN_DIAGRAMS_ITEM, adminMenuFor } from '@/config/menus';
import { conceptDiagramsOffered } from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { getViewer } from '@/server/session';

/** Presentation only; each page performs its own server-side role check (server/authz.ts). */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const viewer = await getViewer();
  if (!viewer || (viewer.role !== 'superadmin' && viewer.role !== 'admin') || viewer.mfaPending) {
    return <>{children}</>;
  }
  // RD-1: the oversight item appears only where the diagram schema is installed, for the Super Admin
  // or an Admin holding the explicit permission. The pages check again on the server.
  const base = adminMenuFor(viewer.role, viewer.permissions);
  const oversight =
    (viewer.role === 'superadmin' || (viewer.permissions ?? []).includes('content_oversight')) &&
    !isDemoMode() &&
    (await conceptDiagramsOffered(db()));
  const menu = oversight
    ? base
        .flatMap((m) => (m.href === '/admin/audit-log' ? [m, ADMIN_DIAGRAMS_ITEM] : [m]))
        .concat(base.some((m) => m.href === '/admin/audit-log') ? [] : [ADMIN_DIAGRAMS_ITEM])
    : base;
  return (
    <AdultShell role={viewer.role} menu={menu} displayName={viewer.displayName} initial={viewer.initial}>
      {children}
    </AdultShell>
  );
}
