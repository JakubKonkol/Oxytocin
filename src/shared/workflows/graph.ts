import type { Catalog } from './catalog';
import type { NodeTypeDef, PortDef, Workflow, WorkflowGroup, WorkflowLink, WorkflowNode } from './schema';
import type { PortType } from './types';

/** Graph helpers shared by validation, the engine and the editor. Pure. */

/** Outputs whose type is the type of an input's link source (Approval, Reroute, Show, Notify). */
export const GENERIC_OUTPUTS: Record<string, Record<string, string>> = {
  'oxy.approval': { approved: 'document' },
  'oxy.reroute': { out: 'in' },
  'oxy.show': { value: 'value' },
  'oxy.notify': { value: 'value' },
};

export const nodeById = (wf: Workflow, id: string): WorkflowNode | undefined => wf.nodes.find((n) => n.id === id);

export const inputDef = (def: NodeTypeDef, port: string): PortDef | undefined =>
  def.inputs.find((p) => p.name === port);
export const outputDef = (def: NodeTypeDef, port: string): PortDef | undefined =>
  def.outputs.find((p) => p.name === port);

export const linksInto = (wf: Workflow, nodeId: string, port?: string): WorkflowLink[] =>
  wf.links.filter((l) => l.to[0] === nodeId && (port === undefined || l.to[1] === port));
export const linksFrom = (wf: Workflow, nodeId: string, port?: string): WorkflowLink[] =>
  wf.links.filter((l) => l.from[0] === nodeId && (port === undefined || l.from[1] === port));

/** The loop group a node belongs to (a node is in at most one loop group). */
export const loopGroupOf = (wf: Workflow, nodeId: string): WorkflowGroup | undefined =>
  wf.groups.find((g) => g.loop && g.nodes.includes(nodeId));

/**
 * The effective type of an output port: generic outputs take the type of their input's link source (recursively);
 * `*` when nothing is linked.
 */
export function outputType(wf: Workflow, catalog: Catalog, nodeId: string, port: string, depth = 0): PortType {
  const node = nodeById(wf, nodeId);
  const def = node ? catalog.get(node.type) : undefined;
  const declared = def ? (outputDef(def, port)?.type ?? '*') : '*';
  const generic = node ? GENERIC_OUTPUTS[node.type]?.[port] : undefined;
  if (!generic || depth > 20) return declared;
  const link = linksInto(wf, nodeId, generic).find((l) => !l.carried);
  if (!link) return declared;
  const source = outputType(wf, catalog, link.from[0], link.from[1], depth + 1);
  return source === '*' ? declared : source;
}

/** Topological order of the nodes over non-carried links (ties: canvas position, top-left first). Null on a cycle. */
export function topoOrder(wf: Workflow): string[] | null {
  const ids = wf.nodes.map((n) => n.id);
  const indeg = new Map(ids.map((id) => [id, 0]));
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const l of wf.links) {
    if (l.carried || !indeg.has(l.from[0]) || !indeg.has(l.to[0])) continue;
    indeg.set(l.to[0], (indeg.get(l.to[0]) ?? 0) + 1);
    next.get(l.from[0])!.push(l.to[0]);
  }
  const pos = new Map(wf.nodes.map((n) => [n.id, n.pos]));
  const byPos = (a: string, b: string) => {
    const pa = pos.get(a)!;
    const pb = pos.get(b)!;
    return pa[0] - pb[0] || pa[1] - pb[1] || a.localeCompare(b);
  };
  const ready = ids.filter((id) => indeg.get(id) === 0).sort(byPos);
  const out: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    out.push(id);
    for (const t of next.get(id)!) {
      indeg.set(t, indeg.get(t)! - 1);
      if (indeg.get(t) === 0) {
        ready.push(t);
        ready.sort(byPos);
      }
    }
  }
  return out.length === ids.length ? out : null;
}

/** Every node reachable from `from` over non-carried links (not including `from`). */
export function descendants(wf: Workflow, from: string, within?: Set<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    for (const l of wf.links) {
      if (l.carried || l.from[0] !== id) continue;
      const t = l.to[0];
      if (within && !within.has(t)) continue;
      if (!seen.has(t)) {
        seen.add(t);
        stack.push(t);
      }
    }
  }
  return seen;
}

/** Every node `to` depends on over non-carried links. */
export function ancestors(wf: Workflow, to: string, within?: Set<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const id = stack.pop()!;
    for (const l of wf.links) {
      if (l.carried || l.to[0] !== id) continue;
      const s = l.from[0];
      if (within && !within.has(s)) continue;
      if (!seen.has(s)) {
        seen.add(s);
        stack.push(s);
      }
    }
  }
  return seen;
}

/** A fresh id not used by any of `taken` ("review", "review-2"…). */
export function freshId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const clean =
    base
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'node';
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean}-${i}`)) return `${clean}-${i}`;
}
