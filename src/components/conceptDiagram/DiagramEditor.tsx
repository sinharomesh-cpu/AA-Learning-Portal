'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useId, useMemo, useState, useTransition } from 'react';
import { Button } from '@/components/Button';
import { INPUT } from '@/components/ui/styles';
import { checkDiagram, type DiagramContent, type DiagramLimits, type DiagramNode } from '@/lib/conceptDiagram';
import {
  discardDraftAction,
  saveDraftAction,
  startDraftAction,
  type DiagramActionResult,
} from '@/app/diagrams/actions';
import { PreviewPublish } from './PreviewPublish';

/**
 * RD-1 shared editor for both authors (NEW LOCAL IMPLEMENTATION). The same component serves the
 * parent and the teacher; only the publish wording differs (PreviewPublish). Nothing is sent but
 * the chapter id and the content: the server knows who is signed in.
 */

type Field = 'title' | 'explanation' | 'example' | 'source' | 'linkLabel';
const FIELD_MAX: Record<Field, number> = { title: 80, explanation: 400, example: 300, source: 120, linkLabel: 40 };

function Status({ result }: { result: DiagramActionResult | null }) {
  if (!result) return null;
  return (
    <p
      role={result.ok ? 'status' : 'alert'}
      className={
        result.ok
          ? 'm-0 rounded-[16px] border border-success-border bg-success-container px-4 py-3 text-[15px] text-on-success-container'
          : 'm-0 rounded-[16px] border border-error bg-error-container px-4 py-3 text-[15px] text-on-error-container'
      }
    >
      {result.message}
    </p>
  );
}

export function StartDraft({ chapterId, label }: { chapterId: string; label: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<DiagramActionResult | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <Button
        className="self-start"
        inactive={pending}
        onClick={() =>
          start(async () => {
            const r = await startDraftAction(chapterId);
            setResult(r);
            if (r.ok) router.refresh();
          })
        }
      >
        {pending ? 'Starting…' : label}
      </Button>
      <Status result={result} />
    </div>
  );
}

export function DiagramEditor({
  chapterId,
  version,
  initial,
  stored,
  limits,
  role,
  publishable,
  scopeCount,
}: {
  chapterId: string;
  version: number;
  /** What the editor starts with (the stored draft, or a starting centre for an empty draft). */
  initial: DiagramContent;
  /** What is saved on the server now (an empty draft has no concepts yet). */
  stored: DiagramContent;
  limits: DiagramLimits;
  role: 'parent' | 'teacher';
  /** Parent: false while the chapter is incomplete (drafts are allowed, publishing is not). */
  publishable: { ok: boolean; reason?: string };
  /** Teacher: the students in scope now (shown only; the server computes the list at publish). */
  scopeCount: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const uid = useId();
  const [saved, setSaved] = useState<DiagramContent>(stored);
  const [d, setD] = useState<DiagramContent>(initial);
  const [pending, start] = useTransition();
  const [result, setResult] = useState<DiagramActionResult | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [linkDraft, setLinkDraft] = useState({ from: '', to: '', label: '' });
  const dirty = useMemo(() => JSON.stringify(d) !== JSON.stringify(saved), [d, saved]);
  const check = checkDiagram(d, { limits, forPublish: false });

  const byParent = (id: string | null) =>
    d.nodes.filter((n) => n.parentId === id).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const nextKey = (prefix: string, taken: Set<string>) => {
    for (let i = 1; ; i += 1) if (!taken.has(`${prefix}${i}`)) return `${prefix}${i}`;
  };
  const setNode = (id: string, field: Field, value: string) =>
    setD((x) => ({
      ...x,
      nodes: x.nodes.map((n) =>
        n.id === id
          ? { ...n, [field]: field === 'title' || field === 'explanation' ? value : value === '' ? null : value }
          : n,
      ),
    }));
  const addChild = (parentId: string) =>
    setD((x) => {
      const id = nextKey('c', new Set(x.nodes.map((n) => n.id)));
      const position = Math.min(
        99,
        x.nodes.filter((n) => n.parentId === parentId).reduce((m, n) => Math.max(m, n.position + 1), 0),
      );
      const node: DiagramNode = {
        id,
        parentId,
        position,
        title: '',
        explanation: '',
        example: null,
        source: null,
        linkLabel: null,
      };
      return { ...x, nodes: [...x.nodes, node] };
    });
  const remove = (id: string) =>
    setD((x) => {
      const gone = new Set([id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const n of x.nodes) {
          if (n.parentId && gone.has(n.parentId) && !gone.has(n.id)) {
            gone.add(n.id);
            grew = true;
          }
        }
      }
      return {
        ...x,
        nodes: x.nodes.filter((n) => !gone.has(n.id)),
        links: x.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)),
      };
    });
  const move = (id: string, dir: -1 | 1) =>
    setD((x) => {
      const node = x.nodes.find((n) => n.id === id)!;
      const sibs = x.nodes
        .filter((n) => n.parentId === node.parentId)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
      const i = sibs.findIndex((n) => n.id === id);
      const j = i + dir;
      if (j < 0 || j >= sibs.length) return x;
      [sibs[i], sibs[j]] = [sibs[j]!, sibs[i]!];
      const pos = new Map(sibs.map((n, k) => [n.id, k]));
      return { ...x, nodes: x.nodes.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id)! } : n)) };
    });
  const addLink = () =>
    setD((x) => {
      const id = nextKey('l', new Set(x.links.map((l) => l.id)));
      return { ...x, links: [...x.links, { id, from: linkDraft.from, to: linkDraft.to, label: linkDraft.label }] };
    });

  const run = (action: () => Promise<DiagramActionResult>, after?: (r: DiagramActionResult) => void) =>
    start(async () => {
      const r = await action();
      setResult(r);
      after?.(r);
    });

  const nodeTitle = (id: string) => d.nodes.find((n) => n.id === id)?.title || id;
  const atLimit = d.nodes.length >= limits.maxNodes;

  const renderNode = (n: DiagramNode, depth: number) => {
    const base = `${uid}-${n.id}`;
    const sibs = byParent(n.parentId);
    const idx = sibs.findIndex((s) => s.id === n.id);
    const field = (f: Field, label: string, multiline = false, hint?: string) => {
      const value = (n[f] ?? '') as string;
      const common = {
        id: `${base}-${f}`,
        value,
        maxLength: FIELD_MAX[f],
        onChange: (e: { target: { value: string } }) => setNode(n.id, f, e.target.value),
        className: `${INPUT} ${multiline ? 'min-h-[88px] py-3' : 'h-12'}`,
      };
      return (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={common.id} className="text-[14px] font-bold">
            {label}
            {hint ? <span className="font-medium text-on-surface-variant"> {hint}</span> : null}
          </label>
          {multiline ? <textarea {...common} rows={3} /> : <input type="text" {...common} />}
        </div>
      );
    };
    return (
      <li key={n.id} className="flex flex-col gap-3">
        <fieldset
          className={`m-0 flex min-w-0 flex-col gap-3 rounded-[20px] border p-4 ${depth === 0 ? 'border-2 border-primary bg-primary-fixed/20' : 'border-card-border'}`}
        >
          <legend className="px-1 text-[13px] font-extrabold uppercase tracking-[.06em] text-on-surface-variant">
            {depth === 0 ? 'Central topic' : `Concept under “${nodeTitle(n.parentId!)}”`}
          </legend>
          {field('title', 'Title')}
          {field('explanation', 'Explanation', true)}
          <div className="grid gap-3 sm:grid-cols-2">
            {field('example', 'Example', false, '(optional)')}
            {field('source', 'Where in the chapter', false, '(optional, e.g. “Page 12”)')}
          </div>
          {depth > 0
            ? field('linkLabel', 'Words on the line from the concept above', false, '(optional, e.g. “is made of”)')
            : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" inactive={atLimit} onClick={() => !atLimit && addChild(n.id)}>
              Add a concept under this
            </Button>
            {depth > 0 ? (
              <>
                <Button
                  variant="secondary"
                  inactive={idx <= 0}
                  onClick={() => idx > 0 && move(n.id, -1)}
                  aria-label={`Move “${n.title || n.id}” up`}
                >
                  Move up
                </Button>
                <Button
                  variant="secondary"
                  inactive={idx >= sibs.length - 1}
                  onClick={() => idx < sibs.length - 1 && move(n.id, 1)}
                  aria-label={`Move “${n.title || n.id}” down`}
                >
                  Move down
                </Button>
                <Button
                  variant="danger"
                  onClick={() => remove(n.id)}
                  aria-label={`Remove “${n.title || n.id}” and the concepts under it`}
                >
                  Remove
                </Button>
              </>
            ) : null}
          </div>
        </fieldset>
        {byParent(n.id).length ? (
          <ul className="m-0 flex list-none flex-col gap-3 border-l-2 border-primary/25 py-0 pl-3 sm:pl-5">
            {byParent(n.id).map((c) => renderNode(c, depth + 1))}
          </ul>
        ) : null}
      </li>
    );
  };

  const centre = byParent(null)[0];
  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="diagram-editor">
      <p className="m-0 text-[15px] text-on-surface-variant">
        Draft version {version} · {d.nodes.length} of {limits.maxNodes} concepts · {d.links.length} of {limits.maxLinks}{' '}
        extra links · <strong>{dirty ? 'Unsaved changes' : 'All changes saved'}</strong>
      </p>
      {centre ? <ul className="m-0 flex list-none flex-col gap-3 p-0">{renderNode(centre, 0)}</ul> : null}

      <fieldset className="m-0 flex min-w-0 flex-col gap-3 rounded-[20px] border border-card-border p-4">
        <legend className="px-1 font-bold">Extra links between concepts (optional)</legend>
        {d.links.length ? (
          <ul className="m-0 flex flex-col gap-2 pl-5">
            {d.links.map((l) => (
              <li key={l.id} className="text-[15px]">
                {nodeTitle(l.from)} — <strong>{l.label}</strong> — {nodeTitle(l.to)}{' '}
                <button
                  type="button"
                  className="ml-1 min-h-11 cursor-pointer rounded-full px-3 font-bold text-on-error-container underline"
                  onClick={() => setD((x) => ({ ...x, links: x.links.filter((y) => y.id !== l.id) }))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-3">
          {(['from', 'to'] as const).map((k) => (
            <div key={k} className="flex flex-col gap-1">
              <label htmlFor={`${uid}-link-${k}`} className="text-[14px] font-bold">
                {k === 'from' ? 'From' : 'To'}
              </label>
              <select
                id={`${uid}-link-${k}`}
                value={linkDraft[k]}
                onChange={(e) => setLinkDraft((x) => ({ ...x, [k]: e.target.value }))}
                className={`${INPUT} h-12`}
              >
                <option value="">Choose a concept</option>
                {d.nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title || n.id}
                  </option>
                ))}
              </select>
            </div>
          ))}
          <div className="flex flex-col gap-1">
            <label htmlFor={`${uid}-link-label`} className="text-[14px] font-bold">
              Words on the link
            </label>
            <input
              id={`${uid}-link-label`}
              type="text"
              maxLength={40}
              value={linkDraft.label}
              onChange={(e) => setLinkDraft((x) => ({ ...x, label: e.target.value }))}
              className={`${INPUT} h-12`}
            />
          </div>
        </div>
        <Button
          variant="secondary"
          className="self-start"
          inactive={!linkDraft.from || !linkDraft.to || !linkDraft.label.trim() || d.links.length >= limits.maxLinks}
          onClick={() => {
            if (!linkDraft.from || !linkDraft.to || !linkDraft.label.trim() || d.links.length >= limits.maxLinks)
              return;
            addLink();
            setLinkDraft({ from: '', to: '', label: '' });
          }}
        >
          Add link
        </Button>
      </fieldset>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-source-note`} className="text-[14px] font-bold">
          Which part of the chapter this covers{' '}
          <span className="font-medium text-on-surface-variant">(optional, e.g. “Pages 2–7”)</span>
        </label>
        <input
          id={`${uid}-source-note`}
          type="text"
          maxLength={200}
          value={d.sourceNote ?? ''}
          onChange={(e) => setD((x) => ({ ...x, sourceNote: e.target.value === '' ? null : e.target.value }))}
          className={`${INPUT} h-12`}
        />
      </div>

      {!check.ok ? (
        <p className="m-0 text-[15px] text-on-error-container" role="note">
          Before saving: {check.problem}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button
          inactive={pending || !dirty || !check.ok}
          onClick={() => {
            if (pending || !dirty || !check.ok) return;
            const sent = d;
            run(
              () => saveDraftAction(chapterId, sent),
              (r) => {
                if (r.ok) {
                  setSaved(sent);
                  router.refresh();
                }
              },
            );
          }}
        >
          {pending ? 'Saving…' : 'Save draft'}
        </Button>
        {confirmDiscard ? (
          <>
            <Button
              variant="danger"
              inactive={pending}
              onClick={() =>
                run(
                  () => discardDraftAction(chapterId),
                  (r) => r.ok && router.replace(`${pathname}?discarded=1`),
                )
              }
            >
              Yes, discard this draft
            </Button>
            <Button variant="secondary" onClick={() => setConfirmDiscard(false)}>
              Keep the draft
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => setConfirmDiscard(true)}>
            Discard draft
          </Button>
        )}
      </div>
      <Status result={result} />

      <PreviewPublish
        chapterId={chapterId}
        content={saved}
        limits={limits}
        role={role}
        dirty={dirty}
        publishable={publishable}
        scopeCount={scopeCount}
      />
    </div>
  );
}
