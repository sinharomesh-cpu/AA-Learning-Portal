'use client';

import { useActionState, useId } from 'react';
import { Button } from '@/components/Button';
import { INPUT } from '@/components/ui/styles';
import { restoreAction, takeDownAction, type OversightFormState } from './actions';

/**
 * RD-1 takedown and restore forms. A reason is always required; the server checks it again, checks
 * who is asking, and writes the audit entry. Nothing is deleted by either action.
 */
export function TakedownForm({
  diagramId,
  chapterId,
  mode,
  who,
}: {
  diagramId: string;
  chapterId: string;
  mode: 'down' | 'restore';
  /** For the accessible name, e.g. "version 2 by Ms Rao". */
  who: string;
}) {
  const uid = useId();
  const [state, action, pending] = useActionState<OversightFormState, FormData>(
    mode === 'down' ? takeDownAction : restoreAction,
    {},
  );
  return (
    <form action={action} className="flex flex-col gap-2" key={state.notice ? `done-${state.at}` : 'form'}>
      <input type="hidden" name="diagramId" value={diagramId} />
      <input type="hidden" name="chapterId" value={chapterId} />
      <label htmlFor={`${uid}-reason`} className="text-[14px] font-bold">
        {mode === 'down' ? 'Reason for taking this version down' : 'Reason for restoring this version'}{' '}
        <span className="font-medium text-on-surface-variant">(10 to 500 characters; kept with the record)</span>
      </label>
      <textarea
        id={`${uid}-reason`}
        name="reason"
        rows={3}
        minLength={10}
        maxLength={500}
        required
        className={`${INPUT} min-h-[88px] py-3`}
      />
      <Button
        type="submit"
        variant={mode === 'down' ? 'danger' : 'secondary'}
        inactive={pending}
        className="self-start"
        aria-label={mode === 'down' ? `Take down ${who}` : `Restore ${who}`}
      >
        {pending ? 'Saving…' : mode === 'down' ? 'Take down' : 'Restore'}
      </Button>
      {state.error ? (
        <p role="alert" className="m-0 text-[15px] font-bold text-on-error-container">
          {state.error}
        </p>
      ) : null}
      {state.notice ? (
        <p role="status" className="m-0 text-[15px] font-bold">
          {state.notice}
        </p>
      ) : null}
    </form>
  );
}
