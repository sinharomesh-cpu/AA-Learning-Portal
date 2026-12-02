import type { MenuItem } from '@/components/shell/AdultShell';

/** Super Admin menu (OC-21, board 66). Integration Health is deferred and absent (OC-19). */
export const ADMIN_MENU: MenuItem[] = [
  { href: '/admin', label: 'Home', icon: 'dashboard', exact: true },
  { href: '/admin/accounts', label: 'Accounts', icon: 'manage_accounts' },
  { href: '/admin/approvals', label: 'Teacher approvals', icon: 'how_to_reg' },
  // CR-15 §5.1 (OC-106 (2)): "AA Pro Verified" checks, the Super Admin's alone.
  { href: '/admin/verification', label: 'Verification', icon: 'verified' },
  { href: '/admin/admins', label: 'Admins', icon: 'admin_panel_settings' },
  { href: '/admin/audit-log', label: 'Audit log', icon: 'receipt_long' },
  { href: '/admin/storage', label: 'Storage', icon: 'cloud_upload' },
  { href: '/admin/rate-proposals', label: 'Rate proposals', icon: 'forum' },
  { href: '/admin/pricing-migration', label: 'Pricing migration', icon: 'table_chart' },
  { href: '/admin/security', label: 'Security', icon: 'security' },
];

const PERMISSION_PAGE: Record<string, string> = {
  '/admin/accounts': 'accounts',
  '/admin/approvals': 'teacher_approvals',
  '/admin/audit-log': 'audit_log',
};

/** The menu for one admin: the Super Admin sees everything; an Admin only their ticked areas. */
export function adminMenuFor(role: 'superadmin' | 'admin', permissions: readonly string[] = []): MenuItem[] {
  if (role === 'superadmin') return ADMIN_MENU;
  return ADMIN_MENU.filter((item) => {
    // Admins, the storage limits (OC-96), the rate proposal limits (CR-13) and the pricing
    // migration and teacher verification (CR-15) are the Super Admin's alone.
    if (
      [
        '/admin/admins',
        '/admin/storage',
        '/admin/rate-proposals',
        '/admin/pricing-migration',
        '/admin/verification',
      ].includes(item.href)
    )
      return false;
    const needed = PERMISSION_PAGE[item.href];
    return !needed || permissions.includes(needed);
  });
}

/** Parent menu from the approved P19 board (OC-33). */
export const PARENT_MENU: MenuItem[] = [
  { href: '/parent', label: 'Family home', icon: 'family_restroom', exact: true },
  { href: '/parent/children', label: 'Children', icon: 'supervisor_account' },
  // Board 57 (approved): the new Teachers item (OC-36, OC-41).
  { href: '/parent/teachers', label: 'Teachers', icon: 'co_present' },
  // Board D4 (approved, OC-82): enquiries sent from public listings (PR-D4a).
  { href: '/parent/enquiries', label: 'My enquiries', icon: 'forum' },
  { href: '/parent/book-ai', label: 'Schedule AI class', icon: 'smart_toy' },
  { href: '/parent/book-teacher', label: 'Book human teacher', icon: 'person_search' },
  { href: '/parent/calendar', label: 'Family calendar', icon: 'calendar_month' },
  { href: '/parent/content', label: 'Content repository', icon: 'folder_shared' },
  // Board HW8 (approved, OC-95): homework and resources teachers shared with the children.
  { href: '/parent/homework', label: 'Homework', icon: 'description' },
  { href: '/parent/history', label: 'Session history', icon: 'history_edu' },
  { href: '/parent/notifications', label: 'Notifications', icon: 'notifications' },
  { href: '/parent/settings', label: 'Settings', icon: 'settings' },
];

/** Teacher menu from the approved P21 board (OC-33). */
export const TEACHER_MENU: MenuItem[] = [
  { href: '/teacher', label: 'Dashboard', icon: 'dashboard', exact: true },
  { href: '/teacher/schedule', label: 'My schedule', icon: 'event_available' },
  { href: '/teacher/availability', label: 'Availability', icon: 'calendar_view_week' },
  { href: '/teacher/students', label: 'Students', icon: 'groups' },
  // Board D5 (approved, OC-82): the teacher's public listing (PR-D2).
  { href: '/teacher/listing', label: 'Looking for students', icon: 'person_search' },
  // Board D6 (approved, OC-82): enquiries from parents (PR-D4a).
  { href: '/teacher/enquiries', label: 'Enquiries', icon: 'forum' },
  { href: '/teacher/resources', label: 'Learning resources', icon: 'library_books' },
  // Boards W1–W2 (CR-17 PR 4, OC-129): the teacher's worksheet library.
  { href: '/teacher/homework', label: 'Homework', icon: 'description' },
  { href: '/teacher/profile', label: 'Profile', icon: 'account_circle' },
];

/**
 * M-20 (board 33): while waiting for approval a teacher can open only their status and profile;
 * the other pages show greyed out until approval (OC-38).
 */
export const TEACHER_PENDING_MENU: MenuItem[] = [
  { href: '/teacher/status', label: 'Account status', icon: 'hourglass_top' },
  { href: '/teacher/profile', label: 'Profile', icon: 'account_circle' },
  ...TEACHER_MENU.filter((item) => item.href !== '/teacher/profile').map((item) => ({ ...item, disabled: true })),
];

/**
 * RD-1 concept diagrams (teacher authoring). NOT part of TEACHER_MENU: the item is added by the
 * teacher layout only when the concept-diagram schema is installed and matches (never in the sample
 * preview, never on a database without the approved SQL), so the feature is not shown before release.
 */
export const TEACHER_DIAGRAMS_ITEM = {
  href: '/teacher/diagrams',
  label: 'Concept diagrams',
  icon: 'history_edu',
} as const;

/**
 * RD-1 concept diagram oversight (Admin area). NOT part of ADMIN_MENU: added by the admin layout
 * only where the concept-diagram schema is installed, for the Super Admin or an Admin holding the
 * 'content_oversight' permission.
 */
export const ADMIN_DIAGRAMS_ITEM = { href: '/admin/diagrams', label: 'Concept diagrams', icon: 'history_edu' } as const;

/**
 * RD-1 concept diagrams (parent overview). NOT part of PARENT_MENU: added by the parent layout
 * under exactly the Teacher item's conditions (schema installed and matching; never in the sample
 * preview), after Content repository. PO decision 3, 15 Nov 2026.
 */
export const PARENT_DIAGRAMS_ITEM = { href: '/parent/diagrams', label: 'Concept diagrams', icon: 'school' } as const;
