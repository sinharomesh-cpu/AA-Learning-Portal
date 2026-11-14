import type { ReactNode } from 'react';
import { layoutDiagram, type DiagramContent, type DiagramNode } from '@/lib/conceptDiagram';

/**
 * RD-1 shared read-only view of one concept diagram (NEW LOCAL IMPLEMENTATION). Used by the
 * editor preview, the parent and teacher authoring pages and every reader. No hooks: renders on
 * the server or the client.
 *
 * Two forms of the same content: the picture (SVG radial tree, scales to the width, 320 px and up)
 * and an outline (nested list) that carries every word, for screen readers, keyboard users and
 * small screens. The picture is described by the outline (aria-describedby), never the only copy.
 */

const SIZE = 1000;
const BOX_W = 168;
const BOX_H = 64;

function lines(text: string, max = 18, count = 3): string[] {
  const words = text.trim().split(/\s+/);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur ? `${cur} ${w}` : w).length <= max) cur = cur ? `${cur} ${w}` : w;
    else {
      if (cur) out.push(cur);
      cur = w.length > max ? `${w.slice(0, max - 1)}…` : w;
    }
    if (out.length === count) break;
  }
  if (out.length < count && cur) out.push(cur);
  if (out.length === count && words.join(' ').length > out.join(' ').length)
    out[count - 1] = `${out[count - 1]!.slice(0, max - 1)}…`;
  return out;
}

export function ConceptDiagramView({
  content,
  idPrefix,
  label,
  heading,
}: {
  content: DiagramContent;
  /** Unique per page, for the outline id the picture points to. */
  idPrefix: string;
  /** Accessible name of the picture, e.g. "Concept diagram: Plants (by your teacher)". */
  label: string;
  heading?: ReactNode;
}) {
  const placed = layoutDiagram(content.nodes, SIZE);
  const at = new Map(placed.map((p) => [p.node.id, p]));
  const outlineId = `${idPrefix}-outline`;
  const children = (id: string) =>
    content.nodes.filter((n) => n.parentId === id).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const centre = content.nodes.find((n) => n.parentId === null);
  const title = (id: string) => content.nodes.find((n) => n.id === id)?.title ?? id;

  const item = (n: DiagramNode): ReactNode => {
    const kids = children(n.id);
    return (
      <li key={n.id} className="flex flex-col gap-1">
        <p className="m-0 text-[15px] leading-[22px]">
          {n.linkLabel ? <span className="text-on-surface-variant">{n.linkLabel}: </span> : null}
          <strong>{n.title}</strong>
        </p>
        <p className="m-0 text-[15px] leading-[22px]">{n.explanation}</p>
        {n.example ? <p className="m-0 text-[14px] leading-5 text-on-surface-variant">Example: {n.example}</p> : null}
        {n.source ? <p className="m-0 text-[13px] leading-5 text-on-surface-variant">Source: {n.source}</p> : null}
        {kids.length ? (
          <ul className="m-0 mt-2 flex list-none flex-col gap-3 border-l-2 border-primary/30 py-0 pl-4">
            {kids.map((k) => item(k))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="concept-diagram">
      {heading}
      {centre ? (
        <svg
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          role="img"
          aria-label={label}
          aria-describedby={outlineId}
          className="h-auto w-full max-w-[720px] self-center rounded-[20px] border border-card-border bg-surface-container-lowest"
        >
          {placed
            .filter((p) => p.node.parentId)
            .map((p) => {
              const from = at.get(p.node.parentId!)!;
              return (
                <g key={`e-${p.node.id}`}>
                  <line
                    x1={from.x}
                    y1={from.y}
                    x2={p.x}
                    y2={p.y}
                    stroke="#006194"
                    strokeOpacity={0.45}
                    strokeWidth={3}
                  />
                  {p.node.linkLabel ? (
                    <text
                      x={(from.x + p.x) / 2}
                      y={(from.y + p.y) / 2 - 6}
                      textAnchor="middle"
                      fontSize={18}
                      fill="#40484f"
                      paintOrder="stroke"
                      stroke="#ffffff"
                      strokeWidth={5}
                    >
                      {p.node.linkLabel}
                    </text>
                  ) : null}
                </g>
              );
            })}
          {content.links.map((l) => {
            const a = at.get(l.from);
            const b = at.get(l.to);
            if (!a || !b) return null;
            return (
              <g key={`l-${l.id}`}>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#1e8e5a" strokeWidth={3} strokeDasharray="10 8" />
                <text
                  x={(a.x + b.x) / 2}
                  y={(a.y + b.y) / 2 + 20}
                  textAnchor="middle"
                  fontSize={18}
                  fill="#13774a"
                  paintOrder="stroke"
                  stroke="#ffffff"
                  strokeWidth={5}
                >
                  {l.label}
                </text>
              </g>
            );
          })}
          {placed.map((p) => {
            const isCentre = p.depth === 0;
            const w = isCentre ? BOX_W + 40 : BOX_W;
            const h = isCentre ? BOX_H + 20 : BOX_H;
            const t = lines(p.node.title, isCentre ? 20 : 17, isCentre ? 3 : 2);
            return (
              <g key={`n-${p.node.id}`}>
                <rect
                  x={p.x - w / 2}
                  y={p.y - h / 2}
                  width={w}
                  height={h}
                  rx={18}
                  fill={isCentre ? '#006194' : '#ffffff'}
                  stroke="#006194"
                  strokeWidth={isCentre ? 0 : 2.5}
                />
                <text
                  x={p.x}
                  y={p.y - ((t.length - 1) * 22) / 2 + 7}
                  textAnchor="middle"
                  fontFamily="Outfit, sans-serif"
                  fontWeight={700}
                  fontSize={isCentre ? 22 : 19}
                  fill={isCentre ? '#ffffff' : '#131b2e'}
                >
                  {t.map((s, i) => (
                    <tspan key={i} x={p.x} dy={i === 0 ? 0 : 22}>
                      {s}
                    </tspan>
                  ))}
                </text>
              </g>
            );
          })}
        </svg>
      ) : null}
      <div id={outlineId} className="flex flex-col gap-3">
        <h4 className="m-0 font-headline text-[18px] font-bold">In words</h4>
        {centre ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">{item(centre)}</ul>
        ) : (
          <p className="m-0 text-[15px]">No concepts yet.</p>
        )}
        {content.links.length ? (
          <div className="flex flex-col gap-1">
            <p className="m-0 text-[15px] font-bold">Other connections</p>
            <ul className="m-0 flex flex-col gap-1 pl-5">
              {content.links.map((l) => (
                <li key={l.id} className="text-[15px] leading-[22px]">
                  {title(l.from)} — {l.label} — {title(l.to)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {content.sourceNote ? (
          <p className="m-0 text-[13px] text-on-surface-variant">From the chapter: {content.sourceNote}</p>
        ) : null}
      </div>
    </div>
  );
}
