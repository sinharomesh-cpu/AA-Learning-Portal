import { describe, expect, it, vi } from 'vitest';

/**
 * RD-1 Teacher dashboard shortcut: in the sample-data mode the "This week" panel is exactly as
 * before and the database is never asked, the same as the sidebar item.
 */
const m = vi.hoisted(() => ({ asked: 0 }));
vi.mock('@/server/demo', () => ({ isDemoMode: () => true }));
vi.mock('@/server/db/client', () => ({
  db: () => {
    throw new Error('the sample-data mode must not open a database');
  },
}));
vi.mock('@/server/conceptDiagrams', () => ({
  teacherDiagramsSummaryRow: async () => {
    m.asked += 1;
    return { label: 'Concept diagrams', value: '9 chapters available', href: '/teacher/diagrams', arrow: true };
  },
}));

const { getTeacherHome } = await import('@/server/teacherHome');
const { PERSONAS } = await import('@/fixtures/personas');

describe('Teacher home in the sample-data mode', () => {
  it('has no Concept diagrams row and does not ask for one', async () => {
    const teacher = Object.values(PERSONAS).find((p) => p.role === 'teacher')!;
    const home = await getTeacherHome(teacher, new Date('2026-11-16T04:00:00Z'));
    expect(home).not.toBeNull();
    expect(home!.summary.length).toBeGreaterThan(0);
    expect(home!.summary.map((r) => r.label)).not.toContain('Concept diagrams');
    expect(home!.summary.some((r) => r.href === '/teacher/diagrams')).toBe(false);
    expect(m.asked).toBe(0);
  });
});
