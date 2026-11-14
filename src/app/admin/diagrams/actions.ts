'use server';

import { revalidatePath } from 'next/cache';
import {
  auditOversightRefusal,
  restoreDiagram,
  takeDownDiagram,
  type OversightResult,
} from '@/server/conceptDiagramOversight';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { realAuthEnabled } from '@/server/realAuth';
import { getViewer } from '@/server/session';

/**
 * RD-1 oversight actions. The actor is the signed-in account; the server function checks again, in
 * the database, that it is the Super Admin or an Admin holding the oversight permission, and audits
 * every attempt. The browser sends a version id and a reason; nothing else.
 */
export interface OversightFormState {
  error?: string;
  notice?: string;
  at?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TEXT: Record<Exclude<OversightResult, { ok: true }>['reason'], string> = {
  denied: 'You may not do this. Nothing was changed.',
  not_found: 'This version could not be found. Nothing was changed.',
  reason: 'Give a reason of 10 to 500 characters. Nothing was changed.',
  already_down: 'This version is already taken down.',
  not_down: 'This version is not taken down.',
};

async function run(fd: FormData, what: 'down' | 'restore'): Promise<OversightFormState> {
  // The sample-data mode (and a deployment with sign-in switched off) has no database and no
  // accounts: nothing to change and nowhere to record.
  if (isDemoMode() || !realAuthEnabled()) return { error: TEXT.denied, at: Date.now() };
  const viewer = await getViewer();
  const diagramId = String(fd.get('diagramId') ?? '');
  const chapterId = String(fd.get('chapterId') ?? '');
  // Refused here, before the server function: still one audit row per submitted attempt.
  const early = !viewer
    ? 'signed_out'
    : viewer.role !== 'superadmin' && viewer.role !== 'admin'
      ? 'role'
      : viewer.mfaPending
        ? 'security_check'
        : null;
  if (early || !viewer) {
    await auditOversightRefusal(
      db(),
      what === 'down' ? 'CONCEPT_DIAGRAM_TAKEN_DOWN' : 'CONCEPT_DIAGRAM_RESTORED',
      viewer?.id ?? null,
      early ?? 'signed_out',
      { diagramId: UUID.test(diagramId) ? diagramId : 'invalid' },
    );
    return { error: TEXT.denied, at: Date.now() };
  }
  const reason = fd.get('reason');
  const r =
    what === 'down'
      ? await takeDownDiagram(db(), viewer.id, diagramId, reason)
      : await restoreDiagram(db(), viewer.id, diagramId, reason);
  if (!r.ok) return { error: TEXT[r.reason], at: Date.now() };
  if (/^[0-9a-f-]{36}$/i.test(chapterId)) revalidatePath(`/admin/diagrams/${chapterId}`);
  revalidatePath('/admin/diagrams');
  return {
    notice:
      what === 'down'
        ? 'Taken down. Readers can no longer see this version. Nothing was deleted.'
        : 'Restored. Readers who had this version can see it again.',
    at: Date.now(),
  };
}

export async function takeDownAction(_: OversightFormState, fd: FormData): Promise<OversightFormState> {
  return run(fd, 'down');
}

export async function restoreAction(_: OversightFormState, fd: FormData): Promise<OversightFormState> {
  return run(fd, 'restore');
}
