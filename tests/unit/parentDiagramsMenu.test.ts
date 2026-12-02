import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PARENT_DIAGRAMS_ITEM, PARENT_MENU, TEACHER_DIAGRAMS_ITEM, TEACHER_MENU } from '@/config/menus';

/**
 * RD-1 parent overview, PO decision 3 (15 Nov 2026): the Parent "Concept diagrams" menu item is
 * gated exactly like the Teacher's: shown only where the RD-1 schema is installed and matches, and
 * never in the sample-data mode. The base menus themselves are unchanged. (The menu is only
 * presentation: the page and the server functions check the role again; see the database tests.)
 */
const m = vi.hoisted(() => ({ role: 'parent', demo: false, offered: true, offeredCalls: 0 }));
vi.mock('@/server/session', () => ({
  getViewer: async () => ({ id: 'p', role: m.role, status: 'active', displayName: 'Sample', initial: 'S' }),
}));
vi.mock('@/server/demo', () => ({ isDemoMode: () => m.demo }));
vi.mock('@/server/db/client', () => ({ db: () => ({}) }));
vi.mock('@/server/conceptDiagrams', () => ({
  conceptDiagramsOffered: async () => {
    m.offeredCalls += 1;
    return m.offered;
  },
}));
vi.mock('@/server/notifications/pageLoad', () => ({ triggerSignedInMaintenance: async () => {} }));
vi.mock('@/server/notifications/view', () => ({ shellNotifications: async () => null }));
vi.mock('@/server/teacherProfile', () => ({ teacherApprovalStatus: async () => 'approved' }));

const { default: ParentLayout } = await import('@/app/parent/layout');
const { default: TeacherLayout } = await import('@/app/teacher/layout');
type Shell = ReactElement<{ menu: Array<{ href: string; label: string }> }>;
const hrefs = async (layout: (p: { children: null }) => Promise<unknown>) =>
  ((await layout({ children: null })) as Shell).props.menu.map((i) => i.href);

beforeEach(() => {
  m.role = 'parent';
  m.demo = false;
  m.offered = true;
  m.offeredCalls = 0;
});

describe('Parent menu: Concept diagrams', () => {
  it('schema installed and not sample-data mode: the item is added once, straight after Content repository; nothing else changes', async () => {
    const got = await hrefs(ParentLayout);
    const base = PARENT_MENU.map((i) => i.href);
    expect(got.filter((h) => h === '/parent/diagrams')).toHaveLength(1);
    expect(got.indexOf('/parent/diagrams')).toBe(got.indexOf('/parent/content') + 1);
    expect(got.filter((h) => h !== '/parent/diagrams')).toEqual(base);
  });
  it('schema not installed or not matching: the item is hidden; the menu is exactly the approved one', async () => {
    m.offered = false;
    expect(await hrefs(ParentLayout)).toEqual(PARENT_MENU.map((i) => i.href));
  });
  it('sample-data mode: hidden, and the database is not even asked', async () => {
    m.demo = true;
    expect(await hrefs(ParentLayout)).toEqual(PARENT_MENU.map((i) => i.href));
    expect(m.offeredCalls).toBe(0);
  });
  it('the approved base menus do not contain the item (it is never shown unconditionally)', () => {
    expect(PARENT_MENU.some((i) => i.href === PARENT_DIAGRAMS_ITEM.href)).toBe(false);
    expect(TEACHER_MENU.some((i) => i.href === TEACHER_DIAGRAMS_ITEM.href)).toBe(false);
    expect(PARENT_MENU.some((i) => i.href === '/parent/content')).toBe(true); // Content repository stays
    expect(PARENT_DIAGRAMS_ITEM).toMatchObject({ href: '/parent/diagrams', label: 'Concept diagrams' });
  });
  it('a non-parent rendering the parent layout gets no parent menu at all', async () => {
    m.role = 'teacher';
    const out = (await ParentLayout({ children: null })) as ReactElement<{ menu?: unknown }>;
    expect(out.props.menu).toBeUndefined();
  });
});

describe('Teacher menu: unchanged', () => {
  it('same conditions, one item after Homework, no second item', async () => {
    m.role = 'teacher';
    const on = await hrefs(TeacherLayout);
    expect(on.filter((h) => h === '/teacher/diagrams')).toHaveLength(1);
    expect(on.indexOf('/teacher/diagrams')).toBe(on.indexOf('/teacher/homework') + 1);
    expect(on.filter((h) => h.includes('diagram'))).toEqual(['/teacher/diagrams']);
    m.offered = false;
    expect(await hrefs(TeacherLayout)).toEqual(TEACHER_MENU.map((i) => i.href));
    m.offered = true;
    m.demo = true;
    expect(await hrefs(TeacherLayout)).toEqual(TEACHER_MENU.map((i) => i.href));
  });
});
