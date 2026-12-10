import { CLI_INFO } from '../ensemble/clis';
import type { EnsembleCli } from '../domain/ensemble';
import { accessOf, type Catalog, widgetValue, writesOf } from './catalog';
import { ancestors, inputDef, linksInto, loopGroupOf, nodeById, outputDef, outputType, topoOrder } from './graph';
import type { AgentSpec, Workflow, WorkflowNode } from './schema';
import { canConnect } from './types';

/** Graph validation (design.md §5.9). Errors block Run; warnings do not. Pure. */

export interface Problem {
  severity: 'error' | 'warning';
  message: string;
  nodeId?: string;
  linkId?: string;
  groupId?: string;
}

/** What the environment says (run dialog / editor footer). Everything optional: unknown means "no problem". */
export interface ValidationEnv {
  isRepo?: boolean;
  mcp?: { enabled: boolean; running: boolean };
  /** Installed CLIs (missing: unknown). */
  clis?: Partial<Record<EnsembleCli, boolean>>;
  /** Settings → AI agents accounts and API profiles (launch ids) the workflow uses, and whether they exist. */
  aiLaunches?: Record<string, boolean>;
}

/** The agent an agent node runs with: its own, else the workflow default. */
export function resolveAgent(wf: Workflow, node: WorkflowNode): AgentSpec {
  return !node.agent || node.agent === 'inherit' ? wf.defaults.agent : node.agent;
}

const isActive = (n: WorkflowNode) => n.mode === 'active';

/** Whether an input port gets a value from its widget (not linked, the widget has a non-empty value). */
export function widgetFeeds(catalog: Catalog, node: WorkflowNode, port: string): boolean {
  const def = catalog.get(node.type);
  const p = def ? inputDef(def, port) : undefined;
  if (!def || !p?.widget) return false;
  const v = widgetValue(def, node.widgets, p.widget);
  return typeof v === 'string' ? v.trim() !== '' : v !== undefined && v !== null;
}

export function validate(wf: Workflow, catalog: Catalog, env: ValidationEnv = {}): Problem[] {
  const problems: Problem[] = [];
  const err = (message: string, at: Omit<Problem, 'severity' | 'message'> = {}) =>
    problems.push({ severity: 'error', message, ...at });
  const warn = (message: string, at: Omit<Problem, 'severity' | 'message'> = {}) =>
    problems.push({ severity: 'warning', message, ...at });

  // Nodes.
  const seen = new Set<string>();
  for (const n of wf.nodes) {
    if (seen.has(n.id)) err(`Two nodes have the id "${n.id}".`, { nodeId: n.id });
    seen.add(n.id);
    if (!catalog.get(n.type))
      err(`Unknown node type "${n.type}" (a custom node is missing or broken).`, { nodeId: n.id });
  }

  // Links.
  for (const l of wf.links) {
    const from = nodeById(wf, l.from[0]);
    const to = nodeById(wf, l.to[0]);
    const fromDef = from ? catalog.get(from.type) : undefined;
    const toDef = to ? catalog.get(to.type) : undefined;
    if (!from || !to) {
      err('A link connects a node that does not exist.', { linkId: l.id });
      continue;
    }
    if (!fromDef || !toDef) continue;
    const out = outputDef(fromDef, l.from[1]);
    const inp = inputDef(toDef, l.to[1]);
    if (!out) {
      err(`${title(from, catalog)} has no output "${l.from[1]}".`, { linkId: l.id, nodeId: from.id });
      continue;
    }
    if (!inp) {
      err(`${title(to, catalog)} has no input "${l.to[1]}".`, { linkId: l.id, nodeId: to.id });
      continue;
    }
    const c = canConnect(outputType(wf, catalog, from.id, out.name), inp.type);
    if (!c.ok) err(`${title(from, catalog)} → ${title(to, catalog)}: ${c.reason}.`, { linkId: l.id, nodeId: to.id });
    if (l.carried) {
      const g = loopGroupOf(wf, from.id);
      if (!g || !g.nodes.includes(to.id))
        err('A carried link must connect two nodes of the same loop group.', { linkId: l.id });
    }
  }

  // Inputs: one link per single input (plus one carried link inside a loop group); required inputs connected.
  for (const n of wf.nodes) {
    const def = catalog.get(n.type);
    if (!def) continue;
    for (const p of def.inputs) {
      const links = linksInto(wf, n.id, p.name);
      const plain = links.filter((l) => !l.carried);
      if (!p.list && plain.length > 1)
        err(`${title(n, catalog)}: the input "${p.label}" takes one link.`, { nodeId: n.id });
      if (links.filter((l) => l.carried).length > 1)
        err(`${title(n, catalog)}: the input "${p.label}" has more than one carried link.`, { nodeId: n.id });
      const required = p.required !== false;
      if (required && isActive(n) && plain.length === 0 && !widgetFeeds(catalog, n, p.name))
        err(`${title(n, catalog)}: the input "${p.label}" is not connected.`, { nodeId: n.id });
    }
    if (n.type === 'oxy.input' && isActive(n)) {
      const askAtRun = widgetValue(def, n.widgets, 'askAtRun') === true;
      if (!askAtRun && !widgetFeeds(catalog, n, 'text') && linksInto(wf, n.id).filter((l) => !l.carried).length === 0)
        err(`${title(n, catalog)}: type a text, turn on "Ask at run" or connect an input.`, { nodeId: n.id });
    }
  }

  // Cycles (outside carried links).
  if (topoOrder(wf) === null) err('The workflow has a cycle. Loops are made with a loop group and carried links.');

  // Groups.
  const inLoop = new Map<string, string>();
  for (const g of wf.groups) {
    for (const id of g.nodes)
      if (!nodeById(wf, id)) err(`The group "${g.title}" lists a node that does not exist.`, { groupId: g.id });
    if (!g.loop) continue;
    for (const id of g.nodes) {
      if (inLoop.has(id)) err(`A node can be in one loop group only (${id}).`, { groupId: g.id, nodeId: id });
      inLoop.set(id, g.id);
    }
    const until = g.loop.until;
    if (until) {
      const u = nodeById(wf, until.node);
      if (!u || !g.nodes.includes(until.node))
        err(`The loop "${g.title}" stops on a node that is not in it.`, { groupId: g.id });
      else {
        const t = outputType(wf, catalog, u.id, until.port);
        if (!['REVIEW', 'RESULT', 'VERDICT'].includes(t))
          err(`The loop "${g.title}" must stop on a REVIEW, RESULT or VERDICT output.`, { groupId: g.id });
      }
    }
  }

  // Writers: ordered by links (they would race on the working tree).
  const writers = wf.nodes.filter((n) => {
    const def = catalog.get(n.type);
    return def && isActive(n) && writesOf(def, n.widgets);
  });
  for (let i = 0; i < writers.length; i++)
    for (let j = i + 1; j < writers.length; j++) {
      const a = writers[i]!;
      const b = writers[j]!;
      if (!ancestors(wf, a.id).has(b.id) && !ancestors(wf, b.id).has(a.id))
        err(
          `${title(a, catalog)} and ${title(b, catalog)} both change the working tree: connect them so one runs after the other.`,
          { nodeId: b.id },
        );
    }

  // Bypass: outputs without a mapping must not feed required inputs of active nodes.
  for (const n of wf.nodes) {
    if (n.mode !== 'bypassed') continue;
    const def = catalog.get(n.type);
    if (!def) continue;
    for (const l of wf.links.filter((x) => x.from[0] === n.id && !x.carried)) {
      if (def.bypass?.[l.from[1]]) continue;
      const to = nodeById(wf, l.to[0]);
      const toDef = to ? catalog.get(to.type) : undefined;
      const p = toDef ? inputDef(toDef, l.to[1]) : undefined;
      if (to && isActive(to) && p && p.required !== false && !p.list)
        err(
          `${title(n, catalog)} cannot be bypassed: its output "${l.from[1]}" is required by ${title(to, catalog)}. Make that input optional or remove the link.`,
          { nodeId: n.id },
        );
    }
  }

  // Agents and sessions.
  for (const n of wf.nodes) {
    const def = catalog.get(n.type);
    if (!def || def.executor.kind !== 'agent' || !isActive(n)) continue;
    const spec = resolveAgent(wf, n);
    if (spec.launch === 'custom' && !spec.customCommand?.trim())
      err(`${title(n, catalog)}: the custom CLI needs a command.`, { nodeId: n.id });
    if (n.type === 'oxy.agent') {
      const skill = widgetValue(def, n.widgets, 'skill');
      if (typeof skill !== 'string' || !skill.trim())
        err(`${title(n, catalog)}: write the node's skill (what it receives, does and returns).`, { nodeId: n.id });
    }
    if (n.session?.continueFrom) {
      const from = nodeById(wf, n.session.continueFrom);
      const fromDef = from ? catalog.get(from.type) : undefined;
      if (!from || !fromDef || fromDef.executor.kind !== 'agent' || !ancestors(wf, n.id).has(from.id))
        err(`${title(n, catalog)} can only continue the session of an agent node upstream.`, { nodeId: n.id });
      else if (resolveAgent(wf, from).launch !== spec.launch)
        err(`${title(n, catalog)} continues ${title(from, catalog)}'s session: both need the same CLI.`, {
          nodeId: n.id,
        });
      else if (resolveAgent(wf, from).launchId !== spec.launchId)
        err(`${title(n, catalog)} continues ${title(from, catalog)}'s session: both need the same account.`, {
          nodeId: n.id,
        });
    }
    if (spec.launchId && env.aiLaunches?.[spec.launchId] === false)
      err(
        `${title(n, catalog)}: its AI agent account or API profile no longer exists (Settings → AI agents). Pick another agent.`,
        { nodeId: n.id },
      );
    if (env.clis && env.clis[spec.launch] === false)
      warn(`${CLI_INFO[spec.launch].displayName} is not installed (${title(n, catalog)}).`, { nodeId: n.id });
  }

  // Environment.
  if (wf.settings.workspace === 'worktree')
    err('Running in a new worktree is not available yet in this beta: choose "Current checkout".');
  if (env.isRepo === false) {
    for (const n of wf.nodes) {
      const def = catalog.get(n.type);
      if (!def || !isActive(n)) continue;
      const usesGit =
        (def.executor.kind === 'agent' && writesOf(def, n.widgets)) ||
        def.id === 'oxy.git-changes' ||
        def.inputs.some((p) => p.type === 'CHANGESET' && linksInto(wf, n.id, p.name).length > 0);
      if (usesGit) err(`${title(n, catalog)} needs a Git repository.`, { nodeId: n.id });
    }
  }
  const hasAgents = wf.nodes.some((n) => isActive(n) && catalog.get(n.type)?.executor.kind === 'agent');
  if (hasAgents && env.mcp && (!env.mcp.enabled || !env.mcp.running))
    warn("Oxytocin's MCP server is off: agents cannot submit their results. Turn it on in Settings (mcp.enabled).");
  return problems;
}

export const title = (n: WorkflowNode, catalog: Catalog): string => n.title || catalog.get(n.type)?.title || n.type;

export const hasErrors = (problems: Problem[]): boolean => problems.some((p) => p.severity === 'error');

/** The access of an agent node in a workflow (exported for the engine and the editor). */
export const nodeAccess = (catalog: Catalog, n: WorkflowNode) => {
  const def = catalog.get(n.type);
  return def ? accessOf(def, n.widgets) : null;
};
