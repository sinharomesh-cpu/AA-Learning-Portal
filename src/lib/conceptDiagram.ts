/**
 * RD-1 Concept Diagram: shared types, validation and layout (NEW LOCAL IMPLEMENTATION, 13 Nov 2026).
 * Safe on client and server. The database checks the same rules again (concept_diagram_problem and
 * the column constraints of the local SQL candidate), so the browser is never the authority.
 * Size limits are NOT defined here: they come from the D1 configuration in the database and are
 * passed in (limits: null means "not configured" and blocks authoring, PO decision D1 Option A).
 */
export interface DiagramNode {
  /** Stable key within the diagram: a-z, 0-9 and '-', 1 to 24 characters. */
  id: string;
  /** null only for the one central topic. */
  parentId: string | null;
  /** Order among siblings, 0 to 99. */
  position: number;
  title: string;
  explanation: string;
  example: string | null;
  /** Where in the chapter, as the author states it (e.g. "Book page 12"). */
  source: string | null;
  /** Optional label on the line from the parent concept (e.g. "is made of"). */
  linkLabel: string | null;
}

export interface DiagramLink {
  id: string;
  from: string;
  to: string;
  /** Always labelled: no unexplained connections. */
  label: string;
}

export interface DiagramContent {
  nodes: DiagramNode[];
  links: DiagramLink[];
  sourceNote: string | null;
}

export interface DiagramLimits {
  maxNodes: number;
  maxLinks: number;
}

export type DiagramCheck = { ok: true } | { ok: false; problem: string };

export const KEY = /^[a-z0-9-]{1,24}$/;

const len = (s: string | null | undefined) => (s ?? '').trim().length;

/** The same rules as the database: shape always; completeness and limits when publishing. */
export function checkDiagram(
  d: DiagramContent,
  opts: { limits: DiagramLimits | null; forPublish: boolean },
): DiagramCheck {
  const fail = (problem: string): DiagramCheck => ({ ok: false, problem });
  if (!Array.isArray(d.nodes) || !Array.isArray(d.links)) return fail('The diagram could not be read.');
  if (opts.limits) {
    if (d.nodes.length > opts.limits.maxNodes || d.links.length > opts.limits.maxLinks) {
      return fail(
        `A concept diagram can have at most ${opts.limits.maxNodes} concepts and ${opts.limits.maxLinks} links.`,
      );
    }
  }
  if (d.sourceNote !== null && d.sourceNote !== undefined && (len(d.sourceNote) < 1 || d.sourceNote.length > 200)) {
    return fail('The source note must be 1 to 200 characters, or empty.');
  }
  const ids = new Set<string>();
  let centres = 0;
  for (const n of d.nodes) {
    if (!KEY.test(n.id) || ids.has(n.id)) return fail('Each concept needs its own short key.');
    ids.add(n.id);
    if (n.parentId === null) centres += 1;
    if (!Number.isInteger(n.position) || n.position < 0 || n.position > 99) return fail('A concept is out of order.');
    if (len(n.title) < 1 || len(n.title) > 80) return fail('Every concept needs a title of up to 80 characters.');
    if (len(n.explanation) < 1 || len(n.explanation) > 400) {
      return fail(`"${n.title.trim() || n.id}" needs an explanation of up to 400 characters.`);
    }
    if (n.example !== null && (len(n.example) < 1 || len(n.example) > 300))
      return fail('An example must be up to 300 characters.');
    if (n.source !== null && (len(n.source) < 1 || len(n.source) > 120))
      return fail('A source must be up to 120 characters.');
    if (n.linkLabel !== null && (len(n.linkLabel) < 1 || len(n.linkLabel) > 40)) {
      return fail('A label on a line must be up to 40 characters.');
    }
  }
  if (d.nodes.length > 0 && centres !== 1) return fail('The diagram needs exactly one central topic.');
  for (const n of d.nodes) {
    if (n.parentId !== null && (!ids.has(n.parentId) || n.parentId === n.id))
      return fail('A concept points to a missing concept.');
  }
  // Every concept must reach the centre (no loops, no islands).
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  for (const n of d.nodes) {
    let cur: DiagramNode | undefined = n;
    const seen = new Set<string>();
    while (cur && cur.parentId !== null) {
      if (seen.has(cur.id)) return fail('Every concept must connect to the central topic.');
      seen.add(cur.id);
      cur = byId.get(cur.parentId);
    }
    if (!cur) return fail('Every concept must connect to the central topic.');
  }
  const linkIds = new Set<string>();
  const pairs = new Set<string>();
  for (const l of d.links) {
    if (!KEY.test(l.id) || linkIds.has(l.id)) return fail('Each link needs its own short key.');
    linkIds.add(l.id);
    if (!ids.has(l.from) || !ids.has(l.to) || l.from === l.to) return fail('A link must join two different concepts.');
    if (pairs.has(`${l.from}>${l.to}`)) return fail('Two concepts can be joined only once in the same direction.');
    pairs.add(`${l.from}>${l.to}`);
    if (len(l.label) < 1 || len(l.label) > 40) return fail('Every link needs a label of up to 40 characters.');
  }
  if (opts.forPublish) {
    if (!opts.limits) return fail('Concept diagram size limits are not configured yet.');
    if (d.nodes.length < 2) return fail('A diagram needs a central topic and at least one concept.');
  }
  return { ok: true };
}

export interface PlacedNode {
  node: DiagramNode;
  x: number;
  y: number;
  depth: number;
}

/**
 * A radial tree: the centre in the middle, its concepts around it, each subtree inside its
 * parent's sector. Deterministic (same diagram, same picture). Coordinates are in a square of side
 * `size`; the renderer scales it to fit.
 */
export function layoutDiagram(nodes: DiagramNode[], size = 1000): PlacedNode[] {
  const centre = nodes.find((n) => n.parentId === null);
  if (!centre) return [];
  const kids = new Map<string, DiagramNode[]>();
  for (const n of nodes) {
    if (n.parentId === null) continue;
    const list = kids.get(n.parentId) ?? [];
    list.push(n);
    kids.set(n.parentId, list);
  }
  for (const list of kids.values()) list.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const leaves = (id: string): number => {
    const k = kids.get(id) ?? [];
    return k.length === 0 ? 1 : k.reduce((s, c) => s + leaves(c.id), 0);
  };
  const depthOf = (id: string, d = 0): number => {
    const k = kids.get(id) ?? [];
    return k.length === 0 ? d : Math.max(...k.map((c) => depthOf(c.id, d + 1)));
  };
  const maxDepth = Math.max(1, depthOf(centre.id));
  const ring = (size / 2 - 90) / maxDepth;
  const out: PlacedNode[] = [{ node: centre, x: size / 2, y: size / 2, depth: 0 }];
  const place = (id: string, from: number, to: number, depth: number) => {
    const k = kids.get(id) ?? [];
    const total = k.reduce((s, c) => s + leaves(c.id), 0);
    let start = from;
    for (const c of k) {
      const span = ((to - from) * leaves(c.id)) / total;
      const angle = start + span / 2;
      out.push({
        node: c,
        x: size / 2 + Math.cos(angle) * ring * depth,
        y: size / 2 + Math.sin(angle) * ring * depth,
        depth,
      });
      place(c.id, start, start + span, depth + 1);
      start += span;
    }
  };
  place(centre.id, -Math.PI / 2, (3 * Math.PI) / 2, 1);
  return out;
}

/** An empty draft's starting point: just the central topic, named after the chapter. */
export function starterDiagram(chapterTitle: string): DiagramContent {
  return {
    nodes: [
      {
        id: 'centre',
        parentId: null,
        position: 0,
        title: chapterTitle.slice(0, 80) || 'Central topic',
        explanation: 'What this chapter is about, in one or two sentences.',
        example: null,
        source: null,
        linkLabel: null,
      },
    ],
    links: [],
    sourceNote: null,
  };
}
