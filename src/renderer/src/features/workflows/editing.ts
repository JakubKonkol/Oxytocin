import { type Catalog, defaultWidgets } from '@shared/workflows/catalog';
import { descendants, freshId, inputDef, loopGroupOf, nodeById, outputDef, outputType } from '@shared/workflows/graph';
import type { AgentSpec, NodeMode, Workflow, WorkflowNode } from '@shared/workflows/schema';
import { canConnect, coercionLabel } from '@shared/workflows/types';

/** Pure edits of a workflow (the canvas, the list view and the tests use them). Every edit returns a new object. */

export function addNode(
  wf: Workflow,
  catalog: Catalog,
  type: string,
  pos: [number, number],
): { wf: Workflow; nodeId: string } {
  const def = catalog.get(type);
  if (!def) return { wf, nodeId: '' };
  const base = def.id.replace(/^(oxy|custom)\./, '');
  const nodeId = freshId(
    base,
    wf.nodes.map((n) => n.id),
  );
  const node: WorkflowNode = {
    id: nodeId,
    type: def.id,
    typeVersion: def.version,
    pos: [Math.round(pos[0]), Math.round(pos[1])],
    mode: 'active',
    widgets: defaultWidgets(def),
    ...(def.executor.kind === 'agent' ? { agent: 'inherit' as const } : {}),
  };
  return { wf: { ...wf, nodes: [...wf.nodes, node] }, nodeId };
}

export function removeNodes(wf: Workflow, ids: readonly string[]): Workflow {
  if (ids.length === 0) return wf;
  const gone = new Set(ids);
  return {
    ...wf,
    nodes: wf.nodes.filter((n) => !gone.has(n.id)),
    links: wf.links.filter((l) => !gone.has(l.from[0]) && !gone.has(l.to[0])),
    groups: wf.groups.map((g) => ({
      ...g,
      nodes: g.nodes.filter((n) => !gone.has(n)),
      ...(g.loop?.until && gone.has(g.loop.until.node) ? { loop: { ...g.loop, until: undefined } } : {}),
    })),
  };
}

export function removeLinks(wf: Workflow, ids: readonly string[]): Workflow {
  if (ids.length === 0) return wf;
  const gone = new Set(ids);
  return { ...wf, links: wf.links.filter((l) => !gone.has(l.id)) };
}

export type ConnectResult = { ok: true; wf: Workflow; coercion?: string } | { ok: false; reason: string };

/**
 * Connects an output to an input: types must be compatible; a single input's old link is replaced; a link back
 * inside a loop group becomes a carried link (the next iteration); any other cycle is refused.
 */
export function connect(wf: Workflow, catalog: Catalog, from: [string, string], to: [string, string]): ConnectResult {
  const src = nodeById(wf, from[0]);
  const dst = nodeById(wf, to[0]);
  const srcDef = src ? catalog.get(src.type) : undefined;
  const dstDef = dst ? catalog.get(dst.type) : undefined;
  if (!src || !dst || !srcDef || !dstDef) return { ok: false, reason: 'Unknown node.' };
  if (!outputDef(srcDef, from[1])) return { ok: false, reason: `${srcDef.title} has no output "${from[1]}".` };
  const port = inputDef(dstDef, to[1]);
  if (!port) return { ok: false, reason: `${dstDef.title} has no input "${to[1]}".` };
  const fromType = outputType(wf, catalog, from[0], from[1]);
  const compat = canConnect(fromType, port.type);
  if (!compat.ok) return { ok: false, reason: compat.reason };
  let carried = false;
  if (from[0] === to[0] || descendants(wf, to[0]).has(from[0])) {
    const g = loopGroupOf(wf, from[0]);
    if (!g || loopGroupOf(wf, to[0])?.id !== g.id)
      return { ok: false, reason: 'This link would make a cycle: put both nodes in a loop group to repeat them.' };
    carried = true;
  }
  const same = (l: Workflow['links'][number]) =>
    l.from[0] === from[0] && l.from[1] === from[1] && l.to[0] === to[0] && l.to[1] === to[1];
  if (wf.links.some(same)) return { ok: false, reason: 'Already connected.' };
  const replaced = port.list
    ? wf.links
    : wf.links.filter((l) => !(l.to[0] === to[0] && l.to[1] === to[1] && !!l.carried === carried));
  const id = freshId(
    'l',
    wf.links.map((l) => l.id),
  );
  return {
    ok: true,
    wf: { ...wf, links: [...replaced, { id, from, to, ...(carried ? { carried: true } : {}) }] },
    ...(compat.coercion ? { coercion: coercionLabel(fromType, port.type) ?? compat.coercion } : {}),
  };
}

/** Bypass / mute toggle of a selection: all of them get `mode` unless all already have it (then active). */
export function toggleMode(wf: Workflow, ids: readonly string[], mode: Exclude<NodeMode, 'active'>): Workflow {
  const set = new Set(ids);
  const selected = wf.nodes.filter((n) => set.has(n.id));
  if (selected.length === 0) return wf;
  const next: NodeMode = selected.every((n) => n.mode === mode) ? 'active' : mode;
  return { ...wf, nodes: wf.nodes.map((n) => (set.has(n.id) ? { ...n, mode: next } : n)) };
}

export const updateNode = (wf: Workflow, id: string, update: (n: WorkflowNode) => WorkflowNode): Workflow => ({
  ...wf,
  nodes: wf.nodes.map((n) => (n.id === id ? update(n) : n)),
});

export const setWidget = (wf: Workflow, id: string, name: string, value: unknown): Workflow =>
  updateNode(wf, id, (n) => ({ ...n, widgets: { ...n.widgets, [name]: value } }));

export const setAgent = (wf: Workflow, id: string, agent: AgentSpec | 'inherit'): Workflow =>
  updateNode(wf, id, (n) => ({ ...n, agent }));

/** Moves nodes; a moved loop group moves its members with it. */
export function moveNodes(wf: Workflow, positions: Record<string, [number, number]>): Workflow {
  if (Object.keys(positions).length === 0) return wf;
  return {
    ...wf,
    nodes: wf.nodes.map((n) => {
      const p = positions[n.id];
      return p ? { ...n, pos: [Math.round(p[0]), Math.round(p[1])] as [number, number] } : n;
    }),
  };
}

export function moveGroup(wf: Workflow, groupId: string, to: [number, number]): Workflow {
  const g = wf.groups.find((x) => x.id === groupId);
  if (!g) return wf;
  const dx = Math.round(to[0] - g.bounds[0]);
  const dy = Math.round(to[1] - g.bounds[1]);
  if (dx === 0 && dy === 0) return wf;
  const members = new Set(g.nodes);
  return {
    ...wf,
    groups: wf.groups.map((x) =>
      x.id === groupId ? { ...x, bounds: [x.bounds[0] + dx, x.bounds[1] + dy, x.bounds[2], x.bounds[3]] } : x,
    ),
    nodes: wf.nodes.map((n) => (members.has(n.id) ? { ...n, pos: [n.pos[0] + dx, n.pos[1] + dy] } : n)),
  };
}

/** Copies of nodes (and the links between them), offset, with fresh ids. */
export function duplicateNodes(wf: Workflow, ids: readonly string[]): { wf: Workflow; ids: string[] } {
  const taken = wf.nodes.map((n) => n.id);
  const map = new Map<string, string>();
  const copies: WorkflowNode[] = [];
  for (const n of wf.nodes) {
    if (!ids.includes(n.id)) continue;
    const id = freshId(n.id.replace(/-\d+$/, ''), [...taken, ...map.values()]);
    map.set(n.id, id);
    copies.push({ ...structuredClone(n), id, pos: [n.pos[0] + 40, n.pos[1] + 40] });
  }
  const linkIds = wf.links.map((l) => l.id);
  const links = wf.links
    .filter((l) => map.has(l.from[0]) && map.has(l.to[0]))
    .map((l) => {
      const id = freshId('l', linkIds);
      linkIds.push(id);
      return {
        ...l,
        id,
        from: [map.get(l.from[0])!, l.from[1]] as [string, string],
        to: [map.get(l.to[0])!, l.to[1]] as [string, string],
      };
    });
  return { wf: { ...wf, nodes: [...wf.nodes, ...copies], links: [...wf.links, ...links] }, ids: [...map.values()] };
}

/**
 * Node search over title, category, description and port types (`REVIEW` lists nodes with REVIEW ports); title
 * matches first.
 */
export function searchNodes(catalog: Catalog, q: string) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const rank = (title: string) => {
    const t = title.toLowerCase();
    const query = terms.join(' ');
    return t === query ? 0 : t.startsWith(query) ? 1 : terms.every((x) => t.includes(x)) ? 2 : 3;
  };
  return [...catalog.values()]
    .filter((d) => {
      const hay = [d.title, d.category, d.description, ...d.inputs.map((p) => p.type), ...d.outputs.map((p) => p.type)]
        .join(' ')
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .map((d, i) => ({ d, i, r: rank(d.title) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.d);
}
