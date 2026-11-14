'use server';

import { revalidatePath } from 'next/cache';
import type { DiagramContent } from '@/lib/conceptDiagram';
import {
  discardDraft,
  publish,
  saveDraft,
  startDraft,
  type DiagramError,
  type DiagramResult,
} from '@/server/conceptDiagrams';
import { db } from '@/server/db/client';
import { isDemoMode } from '@/server/demo';
import { getViewer } from '@/server/session';

/**
 * RD-1 concept diagram actions for both authors (NEW LOCAL IMPLEMENTATION). SEC-1: the author is
 * the signed-in account only. The browser sends a chapter id and, for a save, the diagram content;
 * never an author, teacher or student id. The server functions decide what this account may do.
 */

export type DiagramActionResult =
  { ok: true; message: string; version?: number; recipients?: number } | { ok: false; message: string };

async function author(): Promise<string | null> {
  if (isDemoMode()) return null;
  const viewer = await getViewer();
  if (!viewer || viewer.mfaPending || viewer.status === 'pending_approval') return null;
  return viewer.role === 'parent' || viewer.role === 'teacher' ? viewer.id : null;
}

const TEXT: Record<DiagramError, string> = {
  unavailable: 'Concept diagrams are not available right now. Nothing was changed.',
  not_found: 'This chapter is not available to you. Nothing was changed.',
  no_draft: 'There is no draft to change. Please refresh the page.',
  draft_exists: 'You already have a draft for this chapter. Please refresh the page.',
  invalid: 'The diagram could not be saved.',
  too_many: '',
  no_recipients: 'None of your students has this book right now, so there is no one to share it with.',
  publish_refused: 'This diagram cannot be published yet.',
  busy: 'AA Pro was busy and nothing was changed. Please try again.',
};

function message(r: Extract<DiagramResult<unknown>, { ok: false }>): string {
  if (r.error === 'too_many') {
    const [n, l] = (r.detail ?? '').split(':').map(Number);
    return Number.isInteger(n) && Number.isInteger(l) && n! > 0 && l! >= 0
      ? `A concept diagram can have at most ${n} concepts and ${l} links.`
      : 'This concept diagram has more concepts or links than allowed.';
  }
  if ((r.error === 'invalid' || r.error === 'publish_refused') && r.detail) return r.detail;
  return TEXT[r.error];
}

function done(chapterId: string) {
  revalidatePath(`/teacher/diagrams/${chapterId}`);
  revalidatePath('/parent/content/books', 'layout');
}

export async function startDraftAction(chapterId: string): Promise<DiagramActionResult> {
  const id = await author();
  if (!id || typeof chapterId !== 'string') return { ok: false, message: TEXT.not_found };
  const r = await startDraft(db(), id, chapterId);
  if (!r.ok) return { ok: false, message: message(r) };
  done(chapterId);
  return { ok: true, message: `Draft version ${r.value.version} started.` };
}

export async function saveDraftAction(chapterId: string, content: DiagramContent): Promise<DiagramActionResult> {
  const id = await author();
  if (!id || typeof chapterId !== 'string') return { ok: false, message: TEXT.not_found };
  const r = await saveDraft(db(), id, chapterId, content);
  if (!r.ok) return { ok: false, message: message(r) };
  done(chapterId);
  return { ok: true, message: 'Draft saved. Only you can see it.' };
}

export async function discardDraftAction(chapterId: string): Promise<DiagramActionResult> {
  const id = await author();
  if (!id || typeof chapterId !== 'string') return { ok: false, message: TEXT.not_found };
  const r = await discardDraft(db(), id, chapterId);
  if (!r.ok) return { ok: false, message: message(r) };
  done(chapterId);
  return { ok: true, message: 'Draft discarded. Published versions are unchanged.' };
}

export async function publishAction(chapterId: string): Promise<DiagramActionResult> {
  const id = await author();
  if (!id || typeof chapterId !== 'string') return { ok: false, message: TEXT.not_found };
  const r = await publish(db(), id, chapterId);
  if (!r.ok) return { ok: false, message: message(r) };
  done(chapterId);
  return {
    ok: true,
    version: r.value.version,
    recipients: r.value.recipients,
    message: r.value.recipients
      ? `Version ${r.value.version} is now shared with ${r.value.recipients} ${r.value.recipients === 1 ? 'student' : 'students'}.`
      : `Version ${r.value.version} is published.`,
  };
}
