import { type Catalog, str, widgetValue, writesOf } from './catalog';
import {
  ancestors,
  descendants,
  inputDef,
  linksFrom,
  linksInto,
  loopGroupOf,
  nodeById,
  outputDef,
  topoOrder,
} from './graph';
import { reminderMessage, revisionMessage } from './prompt';
import {
  type AgentSpec,
  type ExecutionAgent,
  isFinishedNodeStatus,
  type Need,
  type NodeExecution,
  type NodeMode,
  type PortDef,
  type PortValue,
  type RunEvent,
  type Workflow,
  type WorkflowAgentLive,
  type WorkflowGroup,
  type WorkflowNode,
  type WorkflowRun,
  type WorkspaceState,
} from './schema';
import { canConnect, isDocumentType, type PortType } from './types';
import { resolveAgent, title } from './validate';

/**
 * The Workflows engine: a pure state machine (design.md §5), like Ensemble's conductor.
 * `reduce(run, event, now, catalog)` returns the next run and the effects the service executes; their results come
 * back as events. Nothing here does I/O.
 */

export type EngineEvent =
  | { type: 'start' }
  | { type: 'workspace-ready'; workspace: WorkspaceState }
  | { type: 'workspace-failed'; error: string }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' }
  | { type: 'interrupted' }
  | { type: 'node-started'; key: string; terminalId?: string; cliSessionId?: string }
  | { type: 'node-start-failed'; key: string; error: string }
  | { type: 'agent-state'; key: string; state: WorkflowAgentLive }
  | { type: 'delivered'; key: string }
  | { type: 'delivery-failed'; key: string; error: string }
  | {
      type: 'submit';
      key: string;
      outputs: Record<string, PortValue>;
      summary: string;
      outcome?: string;
      /** Accepted from the fallback files (no submit call). */
      fromFile?: boolean;
    }
  | { type: 'builtin-done'; key: string; outputs: Record<string, PortValue>; outcome?: string }
  | { type: 'builtin-failed'; key: string; error: string }
  | { type: 'fallback-missing'; key: string }
  | {
      type: 'approval';
      key: string;
      decision: 'approve' | 'changes' | 'reject';
      comment?: string;
      /** The document as the user edited it. */
      content?: string;
    }
  | { type: 'loop-decision'; groupId: string; decision: 'one-more' | 'continue' | 'stop' }
  | { type: 'retry'; key?: string }
  | { type: 'skip'; key: string }
  | { type: 'remind'; key: string }
  | { type: 'ask'; key: string; questionId: string; question: string }
  | { type: 'answer'; questionId: string; answer: string; deliver: boolean }
  | { type: 'progress'; key: string; message: string }
  | { type: 'usage'; costs: Record<string, { costUsd: number; tokens: number }> }
  | { type: 'continue-limit' }
  | { type: 'tick' };

export type EngineEffect =
  | { type: 'prepare-workspace' }
  | {
      type: 'start-agent';
      key: string;
      /** Continue this terminal's running agent (session continuation). */
      continueTerminalId?: string;
      /** Resume this CLI session (Claude Code `--resume`). */
      resumeSessionId?: string;
    }
  | { type: 'deliver'; key: string; text?: string; assignment?: boolean }
  | { type: 'stop-agent'; key: string; close: boolean }
  | { type: 'run-builtin'; key: string }
  | { type: 'check-fallback'; key: string }
  | { type: 'question-answered'; questionId: string; answer: string }
  | { type: 'notify'; level: 'info' | 'warning' | 'error'; title: string; body: string }
  | { type: 'stop-all' }
  | { type: 'finish'; outcome: 'success' | 'failure' | 'stopped' };

export interface ReduceResult {
  run: WorkflowRun;
  effects: EngineEffect[];
  error?: string;
}

export const REMINDER_IDLE_MS = 20_000;
export const MAX_REMINDERS = 2;
export const NOT_READY_MS = 90_000;
const MAX_EVENTS = 400;
const CLIP_TEXT = 24_000;
const MAX_HISTORY_BYTES = 1_000_000;

interface Ctx {
  run: WorkflowRun;
  wf: Workflow;
  catalog: Catalog;
  now: number;
  effects: EngineEffect[];
}

// ── public helpers ─────────────────────────────────────────────────────────────────────────────────────────────

export const execKey = (nodeId: string, iteration?: number): string =>
  iteration === undefined ? nodeId : `${nodeId}#${iteration}`;

/** The frozen workflow of a run: modes and agents overridden for this run, `inherit` resolved. */
export function freezeWorkflow(
  wf: Workflow,
  overrides: { modes?: Record<string, NodeMode>; agents?: Record<string, AgentSpec> } = {},
): Workflow {
  const frozen = structuredClone(wf);
  for (const n of frozen.nodes) {
    const mode = overrides.modes?.[n.id];
    if (mode) n.mode = mode;
    const agent = overrides.agents?.[n.id];
    if (agent) n.agent = agent;
  }
  return frozen;
}

export function initialRun(o: {
  id: string;
  projectId: string;
  workflow: Workflow;
  inputs?: Record<string, string>;
  now: number;
}): WorkflowRun {
  return {
    v: 1,
    id: o.id,
    projectId: o.projectId,
    workflow: o.workflow,
    status: 'queued',
    inputs: o.inputs ?? {},
    executions: {},
    loops: {},
    needs: [],
    events: [],
    eventCount: 0,
    results: [],
    history: { documents: [] },
    createdAt: o.now,
    seq: 0,
  };
}

/** Whether the run needs timer ticks (reminders, stuck agents, limits). */
export const tickDue = (run: WorkflowRun): boolean =>
  run.status === 'running' &&
  Object.values(run.executions).some((e) => e.agent && (e.status === 'running' || e.status === 'starting'));

// ── reducer ────────────────────────────────────────────────────────────────────────────────────────────────────

export function reduce(run: WorkflowRun, event: EngineEvent, now: number, catalog: Catalog): ReduceResult {
  const ctx: Ctx = { run: structuredClone(run), wf: run.workflow, catalog, now, effects: [] };
  ctx.run.workflow = run.workflow; // frozen: never mutated, no need to copy
  const error = apply(ctx, event);
  if (error) return { run, effects: [], error };
  if (ctx.run.status === 'running') schedule(ctx);
  ctx.run.seq += 1;
  return { run: ctx.run, effects: ctx.effects };
}

function apply(ctx: Ctx, e: EngineEvent): string | undefined {
  const { run } = ctx;
  switch (e.type) {
    case 'start':
      if (run.status !== 'queued') return 'The run has already started.';
      run.status = 'preparing';
      run.startedAt = ctx.now;
      log(ctx, `Run of "${ctx.wf.name}" started`);
      ctx.effects.push({ type: 'prepare-workspace' });
      return;
    case 'workspace-ready':
      if (run.status !== 'preparing') return;
      run.workspace = e.workspace;
      run.status = 'running';
      for (const g of ctx.wf.groups)
        if (g.loop) run.loops[g.id] = { iteration: 1, limit: g.loop.maxIterations, done: false };
      return;
    case 'workspace-failed':
      if (run.status !== 'preparing') return;
      finishRun(ctx, 'failed', e.error);
      return;
    case 'pause':
      if (run.status !== 'running') return 'Only a running run can be paused.';
      run.status = 'paused';
      log(ctx, 'Paused: running nodes finish, no new node starts');
      return;
    case 'resume':
      if (run.status !== 'paused') return 'The run is not paused.';
      run.status = 'running';
      // Resuming a run paused by its cost or time limit continues past the limit (it would pause again at once).
      if (run.needs.some((n) => n.kind === 'limit')) run.limitAcknowledged = true;
      run.needs = run.needs.filter((n) => n.kind !== 'limit');
      log(ctx, 'Resumed');
      return;
    case 'continue-limit':
      if (run.status !== 'paused') return;
      run.status = 'running';
      run.needs = run.needs.filter((n) => n.kind !== 'limit');
      run.limitAcknowledged = true;
      log(ctx, 'Continued past the limit');
      return;
    case 'stop':
      if (!['running', 'paused', 'preparing', 'queued', 'failed', 'interrupted'].includes(run.status))
        return 'The run is not active.';
      for (const x of Object.values(run.executions))
        if (!isFinishedNodeStatus(x.status) && x.status !== 'failed') {
          x.status = 'stopped';
          x.endedAt = ctx.now;
        }
      finishRun(ctx, 'stopped');
      return;
    case 'interrupted':
      if (!['running', 'paused', 'preparing'].includes(run.status)) return;
      for (const x of Object.values(run.executions))
        if (x.status === 'starting' || x.status === 'running' || (x.status === 'waiting-user' && x.agent)) {
          x.status = 'stopped';
          x.error = 'Oxytocin was closed while this node ran.';
          if (x.agent) {
            x.agent.live = 'exited';
            x.agent.terminalId = undefined;
          }
        }
      run.needs = run.needs.filter((n) => n.kind === 'approval' || n.kind === 'loop-limit');
      run.status = 'interrupted';
      log(ctx, 'Interrupted: Oxytocin was closed. Retry to continue.', undefined, 'warning');
      return;
    case 'node-started': {
      const x = run.executions[e.key];
      if (!x?.agent || x.status !== 'starting') return;
      x.status = 'running';
      x.agent.live = 'starting';
      x.agent.delivered = false;
      x.agent.delivering = false;
      if (e.terminalId) {
        x.agent.terminalId = e.terminalId;
        x.agent.usedTerminals = [...new Set([...(x.agent.usedTerminals ?? []), e.terminalId])];
      }
      if (e.cliSessionId) {
        x.agent.cliSessionId = e.cliSessionId;
        x.agent.usedSessions = [...new Set([...(x.agent.usedSessions ?? []), e.cliSessionId])];
      }
      x.agent.startedAt = ctx.now;
      log(ctx, 'Agent started', e.key);
      return;
    }
    case 'node-start-failed': {
      const x = run.executions[e.key];
      if (!x) return;
      failExec(ctx, x, `The agent could not start: ${e.error}`);
      return;
    }
    case 'agent-state':
      agentState(ctx, e.key, e.state);
      return;
    case 'delivered': {
      const x = run.executions[e.key];
      if (!x?.agent) return;
      x.agent.delivering = false;
      if (!x.agent.delivered) log(ctx, 'Assignment delivered', e.key);
      x.agent.delivered = true;
      x.agent.deliveredAt = ctx.now;
      x.agent.idleSince = undefined;
      // A message queued while this one was typed is still to be delivered.
      if (x.agent.pending === x.agent.sending) x.agent.pending = undefined;
      x.agent.sending = undefined;
      dropNeeds(ctx, (n) => n.key === e.key && (n.kind === 'delivery-failed' || n.kind === 'agent-stuck'));
      deliverIfNeeded(ctx, x);
      return;
    }
    case 'delivery-failed': {
      const x = run.executions[e.key];
      if (!x?.agent) return;
      x.agent.delivering = false;
      x.agent.sending = undefined;
      addNeed(ctx, { kind: 'delivery-failed', key: e.key, text: `The message could not be typed: ${e.error}` });
      log(ctx, `Delivery failed: ${e.error}`, e.key, 'warning');
      return;
    }
    case 'submit':
      return submit(ctx, e.key, e.outputs, e.summary, e.outcome, e.fromFile === true);
    case 'builtin-done': {
      const x = run.executions[e.key];
      if (!x || x.status !== 'running') return;
      completeExec(ctx, x, e.outputs, e.outcome);
      return;
    }
    case 'builtin-failed': {
      const x = run.executions[e.key];
      if (!x || x.status !== 'running') return;
      failExec(ctx, x, e.error);
      return;
    }
    case 'fallback-missing': {
      const x = run.executions[e.key];
      if (!x?.agent || x.status !== 'running') return;
      x.status = 'waiting-user';
      addNeed(ctx, {
        kind: 'agent-stuck',
        key: e.key,
        text: `${nodeTitle(ctx, x.nodeId)} stopped without submitting its outputs. Open its terminal, remind it, retry or skip.`,
      });
      return;
    }
    case 'approval':
      return approval(ctx, e.key, e.decision, e.comment ?? '', e.content);
    case 'loop-decision':
      return loopDecision(ctx, e.groupId, e.decision);
    case 'retry':
      return retry(ctx, e.key);
    case 'skip':
      return skip(ctx, e.key);
    case 'remind': {
      const x = run.executions[e.key];
      if (!x?.agent || (x.status !== 'running' && x.status !== 'waiting-user')) return 'The node has no running agent.';
      if (x.status === 'waiting-user') x.status = 'running';
      dropNeeds(ctx, (n) => n.key === e.key && (n.kind === 'agent-stuck' || n.kind === 'delivery-failed'));
      x.agent.reminders = 0;
      x.agent.fallbackChecked = false;
      queueMessage(ctx, x, x.agent.delivered ? reminderMessage({ nodeTitle: nodeTitle(ctx, x.nodeId) }) : undefined);
      return;
    }
    case 'ask': {
      const x = run.executions[e.key];
      if (!x) return 'Unknown node.';
      addNeed(ctx, { kind: 'question', key: e.key, text: e.question, id: e.questionId });
      log(ctx, `Asks: ${e.question.slice(0, 200)}`, e.key);
      ctx.effects.push({
        type: 'notify',
        level: 'warning',
        title: `${nodeTitle(ctx, x.nodeId)} asks you`,
        body: e.question.slice(0, 200),
      });
      return;
    }
    case 'answer': {
      const need = run.needs.find((n) => n.id === e.questionId);
      if (!need) return 'The question was already answered.';
      dropNeeds(ctx, (n) => n.id === e.questionId);
      log(ctx, `Answered: ${e.answer.slice(0, 200)}`, need.key);
      ctx.effects.push({ type: 'question-answered', questionId: e.questionId, answer: e.answer });
      const x = need.key ? run.executions[need.key] : undefined;
      if (e.deliver && x?.agent)
        queueMessage(ctx, x, `[Workflow] The user answered your question (${need.text.slice(0, 80)}): ${e.answer}`);
      return;
    }
    case 'progress': {
      const x = run.executions[e.key];
      if (x?.agent) x.agent.progress = e.message.slice(0, 200);
      return;
    }
    case 'usage': {
      let total = 0;
      for (const [key, c] of Object.entries(e.costs)) {
        const x = run.executions[key];
        if (!x?.agent) continue;
        x.agent.costUsd = Math.max(c.costUsd, x.agent.costUsd ?? 0);
        x.agent.tokens = Math.max(c.tokens, x.agent.tokens ?? 0);
      }
      const live = new Set<string>();
      for (const x of Object.values(run.executions)) {
        total += x.agent?.costUsd ?? 0;
        for (const s of x.agent?.usedSessions ?? []) live.add(s);
      }
      // Retried executions still cost what they cost (unless a current one resumed their session and counts it).
      for (const r of run.retiredUsage ?? []) if (!r.sessions.some((s) => live.has(s))) total += r.costUsd;
      run.costUsd = total;
      const max = ctx.wf.settings.maxCostUsd;
      if (max && total >= max && run.status === 'running' && !run.limitAcknowledged) {
        run.status = 'paused';
        addNeed(ctx, { kind: 'limit', text: `The run reached its cost limit ($${max.toFixed(2)}).` });
        ctx.effects.push({ type: 'notify', level: 'warning', title: 'Workflow paused', body: 'Cost limit reached.' });
      }
      return;
    }
    case 'tick':
      tick(ctx);
      return;
  }
}

// ── scheduling ─────────────────────────────────────────────────────────────────────────────────────────────────

function schedule(ctx: Ctx): void {
  const order = topoOrder(ctx.wf) ?? ctx.wf.nodes.map((n) => n.id);
  for (let pass = 0; pass < 50 && ctx.run.status === 'running'; pass++) {
    let changed = false;
    for (const nodeId of order) {
      const g = loopGroupOf(ctx.wf, nodeId);
      if (g) continue;
      if (createInstance(ctx, nodeId, undefined)) changed = true;
    }
    for (const g of ctx.wf.groups) if (g.loop && processLoop(ctx, g, order)) changed = true;
    // A loop's limit can fail the run: nothing more starts.
    if (ctx.run.status !== 'running') return;
    if (startReady(ctx, order)) changed = true;
    if (!changed) break;
  }
  checkCompletion(ctx);
}

type Resolved = { pending: true } | { pending: false; values: PortValue[] };

/** Creates the execution of a node instance when its inputs are resolved. Returns whether it changed the run. */
function createInstance(ctx: Ctx, nodeId: string, iteration: number | undefined): boolean {
  const key = execKey(nodeId, iteration);
  if (ctx.run.executions[key]) return false;
  const node = nodeById(ctx.wf, nodeId);
  const def = node ? ctx.catalog.get(node.type) : undefined;
  if (!node || !def) return false;
  const base: NodeExecution = {
    key,
    nodeId,
    ...(iteration !== undefined ? { iteration } : {}),
    status: 'pending',
    inputs: {},
    outputs: {},
    attempts: (ctx.run.retried?.[key] ?? 0) + 1,
    revisions: 0,
  };
  if (node.mode === 'muted') {
    ctx.run.executions[key] = { ...base, status: 'muted', endedAt: ctx.now };
    return true;
  }
  const inputs: Record<string, PortValue[]> = {};
  for (const p of def.inputs) {
    const r = resolveInput(ctx, node, p, iteration);
    if (r.pending) return false;
    if (r.values.length) inputs[p.name] = r.values;
  }
  if (node.mode === 'bypassed') {
    const mapped = Object.values(def.bypass ?? {});
    if (mapped.length > 0 && mapped.every((port) => !inputs[port]?.length)) {
      ctx.run.executions[key] = {
        ...base,
        status: 'skipped',
        inputs,
        reason: 'Bypassed without input',
        endedAt: ctx.now,
      };
      return true;
    }
    ctx.run.executions[key] = {
      ...base,
      status: 'bypassed',
      inputs,
      outputs: bypassOutputs(ctx, node, inputs),
      endedAt: ctx.now,
    };
    return true;
  }
  const missing = def.inputs.find((p) => p.required !== false && !inputs[p.name]?.length);
  if (missing) {
    ctx.run.executions[key] = {
      ...base,
      status: 'skipped',
      inputs,
      reason: `No value for "${missing.label}"`,
      endedAt: ctx.now,
    };
    return true;
  }
  ctx.run.executions[key] = { ...base, status: 'ready', inputs };
  return true;
}

function bypassOutputs(ctx: Ctx, node: WorkflowNode, inputs: Record<string, PortValue[]>): Record<string, PortValue> {
  const def = ctx.catalog.get(node.type)!;
  const out: Record<string, PortValue> = {};
  for (const [port, from] of Object.entries(def.bypass ?? {})) {
    const v = inputs[from]?.[0];
    const p = outputDef(def, port);
    if (v && p) out[port] = coerce(v, p.type === '*' ? v.type : p.type);
  }
  return out;
}

function resolveInput(ctx: Ctx, node: WorkflowNode, p: PortDef, iteration: number | undefined): Resolved {
  const links = linksInto(ctx.wf, node.id, p.name);
  const carried = links.find((l) => l.carried);
  const plain = links.filter((l) => !l.carried);
  if (carried && iteration !== undefined && iteration > 1) {
    // The previous iteration's value (or the latest earlier one; the initial value when none was produced).
    for (let k = iteration - 1; k >= 1; k--) {
      const src = ctx.run.executions[execKey(carried.from[0], k)];
      if (!src) continue;
      if (!isFinishedNodeStatus(src.status)) return { pending: true };
      const v = src.outputs[carried.from[1]];
      if (v) return { pending: false, values: [coerce(v, targetType(p, v))] };
    }
  }
  if (plain.length === 0) {
    if (node.type === 'oxy.input' && p.name === 'text') {
      const typed = ctx.run.inputs[node.id];
      const def = ctx.catalog.get(node.type)!;
      const text = typed ?? str(widgetValue(def, node.widgets, 'text'), '');
      return { pending: false, values: text.trim() ? [{ type: 'TEXT', text, producedAt: ctx.now }] : [] };
    }
    if (p.widget) {
      const def = ctx.catalog.get(node.type)!;
      const v = widgetValue(def, node.widgets, p.widget);
      if (typeof v === 'string' && v.trim()) {
        if (p.type === 'FILES')
          return {
            pending: false,
            values: [
              {
                type: 'FILES',
                files: v
                  .split(/\r?\n|,/)
                  .map((s) => s.trim())
                  .filter(Boolean),
                producedAt: ctx.now,
              },
            ],
          };
        return { pending: false, values: [{ type: 'TEXT', text: v, producedAt: ctx.now }] };
      }
    }
    return { pending: false, values: [] };
  }
  const values: PortValue[] = [];
  for (const l of plain) {
    const r = resolveSource(ctx, l.from[0], l.from[1], node.id, iteration, p.list === true);
    if (r.pending) return r;
    for (const v of r.values) values.push(coerce(v, targetType(p, v)));
  }
  return { pending: false, values: p.list ? values : values.slice(0, 1) };
}

const targetType = (p: PortDef, v: PortValue): PortType => (p.type === '*' ? v.type : p.type);

/** The value(s) an output produced, as a consumer sees it (design.md §5.6 for values leaving a loop group). */
function resolveSource(
  ctx: Ctx,
  fromNode: string,
  fromPort: string,
  consumer: string,
  consumerIteration: number | undefined,
  intoList: boolean,
): Resolved {
  const srcGroup = loopGroupOf(ctx.wf, fromNode);
  const consumerGroup = loopGroupOf(ctx.wf, consumer);
  if (!srcGroup) {
    const x = ctx.run.executions[fromNode];
    if (!x || !isFinishedNodeStatus(x.status)) return { pending: true };
    const v = x.outputs[fromPort];
    return { pending: false, values: v ? [v] : [] };
  }
  if (srcGroup === consumerGroup) {
    const x = ctx.run.executions[execKey(fromNode, consumerIteration ?? 1)];
    if (!x || !isFinishedNodeStatus(x.status)) return { pending: true };
    const v = x.outputs[fromPort];
    return { pending: false, values: v ? [v] : [] };
  }
  // Leaving the loop group: only once the loop is done and every instance of the source has finished.
  const ls = ctx.run.loops[srcGroup.id];
  if (!ls?.done) return { pending: true };
  const instances: NodeExecution[] = [];
  for (let k = 1; k <= ls.iteration; k++) {
    const x = ctx.run.executions[execKey(fromNode, k)];
    if (!x) continue;
    if (!isFinishedNodeStatus(x.status)) return { pending: true };
    instances.push(x);
  }
  const produced = instances.map((x) => x.outputs[fromPort]).filter((v): v is PortValue => v !== undefined);
  if (intoList) return { pending: false, values: produced };
  const last = produced.at(-1);
  if (last) return { pending: false, values: [last] };
  const carried = linksFrom(ctx.wf, fromNode, fromPort).find((l) => l.carried);
  if (carried) {
    // The carried chain never produced a value: the initial value of the carried target port.
    const first = ctx.run.executions[execKey(carried.to[0], 1)];
    const initial = first?.inputs[carried.to[1]]?.[0];
    if (initial) return { pending: false, values: [initial] };
  }
  return { pending: false, values: [] };
}

/** Converts a value for an input of another type (design.md §3 coercions). */
export function coerce(v: PortValue, to: PortType): PortValue {
  if (to === '*' || v.type === to) return v;
  if (to === 'TEXT') {
    if (isDocumentType(v.type)) {
      const content = v.content ?? '';
      const text =
        content.length > CLIP_TEXT
          ? `${content.slice(0, CLIP_TEXT)}\n\n[… clipped; the full document: ${v.file ?? 'see the node output'}]`
          : content;
      return { ...v, type: 'TEXT', text };
    }
    if (v.type === 'FILES') return { ...v, type: 'TEXT', text: (v.files ?? []).join('\n') };
    if (v.type === 'VERDICT') return { ...v, type: 'TEXT' };
  }
  if (isDocumentType(to) && v.type === 'TEXT') return { ...v, type: to, content: v.text ?? '' };
  if (to === 'DOCUMENT' && isDocumentType(v.type)) return { ...v, type: v.type };
  if (to === 'VERDICT') {
    if (v.type === 'REVIEW') return { ...v, type: 'VERDICT', text: str(v.meta?.['verdict'], 'changes') };
    if (v.type === 'RESULT') return { ...v, type: 'VERDICT', text: v.meta?.['exitCode'] === 0 ? 'pass' : 'fail' };
  }
  if (to === 'FILES' && v.type === 'CHANGESET')
    return { ...v, type: 'FILES', files: (v.changeset?.files ?? []).map((f) => f.path) };
  return v;
}

// ── loops ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The nodes of a final-check iteration: the `until` node and its in-group ancestors that do not write. */
function checkSet(ctx: Ctx, g: WorkflowGroup): Set<string> {
  const members = new Set(g.nodes);
  const u = g.loop?.until?.node;
  if (!u) return new Set();
  const set = new Set([u]);
  for (const a of ancestors(ctx.wf, u, members)) {
    const n = nodeById(ctx.wf, a);
    const def = n ? ctx.catalog.get(n.type) : undefined;
    if (n && def && !writesOf(def, n.widgets)) set.add(a);
  }
  return set;
}

/**
 * A final check re-runs the checking node on the last fix. It is only possible (and useful) when the checking node
 * does not depend on a writer of the same iteration: then the last iteration's changes were already checked.
 */
function finalCheckUseful(ctx: Ctx, g: WorkflowGroup): boolean {
  const u = g.loop?.until?.node;
  if (!u) return false;
  const set = checkSet(ctx, g);
  return [...ancestors(ctx.wf, u, new Set(g.nodes))].every((a) => set.has(a));
}

function untilMet(g: WorkflowGroup, x: NodeExecution | undefined): boolean {
  const until = g.loop?.until;
  if (!until || !x || x.status !== 'done') return false;
  const v = x.outputs[until.port];
  if (!v) return false;
  if (until.equals === 'approve') return v.meta?.['verdict'] === 'approve' || v.text === 'approve';
  return v.meta?.['exitCode'] === 0 || v.text === 'pass';
}

function processLoop(ctx: Ctx, g: WorkflowGroup, order: string[]): boolean {
  const ls = ctx.run.loops[g.id];
  const loop = g.loop!;
  if (!ls) return false;
  let changed = false;
  const members = new Set(g.nodes);
  const k = ls.iteration;
  const until = loop.until?.node;
  const ux = until ? ctx.run.executions[execKey(until, k)] : undefined;

  // Exit as soon as the checking node approves (its in-group descendants of this iteration are skipped).
  if (!ls.done && until && untilMet(g, ux)) {
    ls.done = true;
    ls.exitReason = 'until';
    ls.verdict = str(ux!.outputs[loop.until!.port]?.meta?.['verdict'] ?? ux!.outputs[loop.until!.port]?.text, '');
    log(ctx, `Loop "${g.title}" done in iteration ${k}: ${ls.verdict || 'condition met'}`);
    for (const d of descendants(ctx.wf, until, members)) {
      const key = execKey(d, k);
      if (!ctx.run.executions[key])
        ctx.run.executions[key] = {
          key,
          nodeId: d,
          iteration: k,
          status: 'skipped',
          inputs: {},
          outputs: {},
          attempts: 1,
          revisions: 0,
          reason: 'Loop done',
          endedAt: ctx.now,
        };
    }
    changed = true;
  }

  // Instances of the current iteration.
  const only = ls.checkOnly ? checkSet(ctx, g) : null;
  const skipAfterDone = ls.done && until ? descendants(ctx.wf, until, members) : new Set<string>();
  for (const id of order) {
    if (!members.has(id)) continue;
    if (only && !only.has(id)) continue;
    if (skipAfterDone.has(id)) continue;
    if (createInstance(ctx, id, k)) changed = true;
  }
  if (ls.done) return changed;
  // A skipped checking node (its inputs are absent) ends the loop: no round can meet the condition.
  if (until && ctx.run.executions[execKey(until, k)]?.status === 'skipped') {
    ls.done = true;
    ls.exitReason = 'limit';
    log(ctx, `Loop "${g.title}" ended: its checking node was skipped`, undefined, 'warning');
    return true;
  }

  // The iteration is complete when every instance it runs has finished.
  const expected = g.nodes.filter((id) => !only || only.has(id));
  const complete = expected.every((id) => {
    const x = ctx.run.executions[execKey(id, k)];
    return x && isFinishedNodeStatus(x.status);
  });
  if (!complete || ls.asking) return changed;
  if (ls.checkOnly) return limitReached(ctx, g) || changed;
  if (k < ls.limit) {
    ls.iteration = k + 1;
    log(ctx, `Loop "${g.title}": iteration ${k + 1}`);
    return true;
  }
  if (loop.finalCheck && until && finalCheckUseful(ctx, g)) {
    ls.iteration = k + 1;
    ls.checkOnly = true;
    log(ctx, `Loop "${g.title}": final check after the last fix`);
    return true;
  }
  return limitReached(ctx, g) || changed;
}

function limitReached(ctx: Ctx, g: WorkflowGroup): boolean {
  const ls = ctx.run.loops[g.id]!;
  const onLimit = g.loop!.onLimit;
  if (onLimit === 'continue') {
    ls.done = true;
    ls.exitReason = 'limit';
    log(ctx, `Loop "${g.title}" reached its limit; continuing`, undefined, 'warning');
    return true;
  }
  if (onLimit === 'fail') {
    ls.done = true;
    ls.exitReason = 'limit';
    finishRun(ctx, 'failed', `The loop "${g.title}" reached its limit without meeting its condition.`);
    return true;
  }
  ls.asking = true;
  addNeed(ctx, {
    kind: 'loop-limit',
    groupId: g.id,
    text: `The loop "${g.title}" reached its limit (${ls.limit} rounds) without meeting its condition.`,
  });
  ctx.effects.push({
    type: 'notify',
    level: 'warning',
    title: `Loop "${g.title}" needs you`,
    body: 'One more round, continue or stop?',
  });
  return true;
}

function loopDecision(ctx: Ctx, groupId: string, decision: 'one-more' | 'continue' | 'stop'): string | undefined {
  const g = ctx.wf.groups.find((x) => x.id === groupId);
  const ls = ctx.run.loops[groupId];
  if (!g?.loop || !ls?.asking) return 'The loop is not waiting for a decision.';
  ls.asking = false;
  dropNeeds(ctx, (n) => n.kind === 'loop-limit' && n.groupId === groupId);
  if (decision === 'stop') {
    apply(ctx, { type: 'stop' });
    return;
  }
  if (decision === 'continue') {
    ls.done = true;
    ls.exitReason = 'user';
    log(ctx, `Loop "${g.title}": continuing with the latest values`);
    return;
  }
  if (ls.checkOnly) {
    // The rest of the final-check iteration runs (the fix), then a final check again.
    ls.checkOnly = false;
    ls.limit = ls.iteration;
  } else {
    ls.limit = ls.iteration + 1;
    ls.iteration += 1;
  }
  log(ctx, `Loop "${g.title}": one more round`);
  return;
}

// ── starting executions ────────────────────────────────────────────────────────────────────────────────────────

const PURE_BUILTINS = new Set(['input', 'join', 'reroute', 'show', 'notify', 'approval']);

function isWriterExec(ctx: Ctx, x: NodeExecution): boolean {
  const n = nodeById(ctx.wf, x.nodeId);
  const def = n ? ctx.catalog.get(n.type) : undefined;
  return !!n && !!def && writesOf(def, n.widgets);
}

const ACTIVE = new Set(['starting', 'running']);

function startReady(ctx: Ctx, order: string[]): boolean {
  const rank = new Map(order.map((id, i) => [id, i]));
  const ready = Object.values(ctx.run.executions)
    .filter((x) => x.status === 'ready')
    .sort((a, b) => (rank.get(a.nodeId) ?? 0) - (rank.get(b.nodeId) ?? 0) || (a.iteration ?? 0) - (b.iteration ?? 0));
  let changed = false;
  for (const x of ready) {
    const node = nodeById(ctx.wf, x.nodeId)!;
    const def = ctx.catalog.get(node.type)!;
    const all = Object.values(ctx.run.executions);
    const writerRunning = all.some((y) => ACTIVE.has(y.status) && isWriterExec(ctx, y));
    if (def.executor.kind === 'builtin' && PURE_BUILTINS.has(def.executor.id)) {
      runPure(ctx, x, node, def.executor.id);
      changed = true;
      continue;
    }
    const writes = writesOf(def, node.widgets);
    if (writes && writerRunning) continue;
    const consumesChanges = Object.values(x.inputs).some((vs) => vs.some((v) => v.type === 'CHANGESET'));
    if (consumesChanges && writerRunning) continue;
    if (def.executor.kind === 'builtin') {
      x.status = 'running';
      x.startedAt = ctx.now;
      ctx.effects.push({ type: 'run-builtin', key: x.key });
      changed = true;
      continue;
    }
    const runningAgents = all.filter((y) => y.agent && ACTIVE.has(y.status)).length;
    if (runningAgents >= ctx.wf.settings.maxConcurrentAgents) continue;
    startAgent(ctx, x, node);
    changed = true;
  }
  return changed;
}

function startAgent(ctx: Ctx, x: NodeExecution, node: WorkflowNode): void {
  const spec = resolveAgent(ctx.wf, node);
  x.status = 'starting';
  x.startedAt = ctx.now;
  const agent: ExecutionAgent = { spec, reminders: 0, sessionRoot: node.id };
  const effect: Extract<EngineEffect, { type: 'start-agent' }> = { type: 'start-agent', key: x.key };
  const from = node.session?.continueFrom;
  if (from) {
    // The latest execution in that session chain.
    const chain = Object.values(ctx.run.executions)
      .filter((y) => y.agent && y.key !== x.key && (y.nodeId === from || y.agent.sessionRoot === from))
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
    agent.sessionRoot = from;
    if (chain?.agent?.terminalId && chain.agent.live !== 'exited') effect.continueTerminalId = chain.agent.terminalId;
    else if (chain?.agent?.cliSessionId) effect.resumeSessionId = chain.agent.cliSessionId;
    if (chain?.agent) chain.agent.handedOver = true;
  }
  const resumed = ctx.run.resumeSessions?.[x.key];
  if (!effect.continueTerminalId && !effect.resumeSessionId && resumed) effect.resumeSessionId = resumed;
  x.agent = agent;
  log(
    ctx,
    `Starting ${spec.launch}${spec.model ? ` · ${spec.model}` : ''}${spec.effort ? ` · ${spec.effort}` : ''}`,
    x.key,
  );
  ctx.effects.push(effect);
}

function runPure(ctx: Ctx, x: NodeExecution, node: WorkflowNode, id: string): void {
  const def = ctx.catalog.get(node.type)!;
  x.startedAt = ctx.now;
  const first = (port: string) => x.inputs[port]?.[0];
  switch (id) {
    case 'input': {
      const text = first('text')?.text?.trim() ?? '';
      const context = (x.inputs['context'] ?? []).map((v) => v.text ?? v.content ?? '').filter((t) => t.trim());
      const files = first('files')?.files ?? [];
      const parts = [text];
      if (context.length) parts.push(`## Context\n\n${context.join('\n\n')}`);
      if (files.length) parts.push(`## Files to read first\n\n${files.map((f) => `- ${f}`).join('\n')}`);
      const brief = parts.filter((p) => p.trim()).join('\n\n');
      if (!brief.trim()) {
        failExec(ctx, x, 'The input is empty.');
        return;
      }
      completeExec(ctx, x, { brief: { type: 'TEXT', text: brief, producedAt: ctx.now, from: x.key } });
      return;
    }
    case 'join': {
      const headings = widgetValue(def, node.widgets, 'headings') !== false;
      const titleText = str(widgetValue(def, node.widgets, 'title'), '').trim();
      const parts = (x.inputs['parts'] ?? []).map((v, i) => {
        const body = v.content ?? v.text ?? '';
        const src = v.from ? nodeTitle(ctx, v.from.split('#')[0]!) : `Part ${i + 1}`;
        return headings ? `## ${src}\n\n${body}` : body;
      });
      const content = [titleText ? `# ${titleText}` : '', ...parts].filter(Boolean).join('\n\n');
      completeExec(ctx, x, { document: { type: 'DOCUMENT', content, producedAt: ctx.now, from: x.key } });
      return;
    }
    case 'reroute': {
      const v = first('in');
      completeExec(ctx, x, v ? { out: v } : {});
      return;
    }
    case 'show': {
      const v = first('value');
      if (v)
        ctx.run.results.push({
          nodeId: node.id,
          title: str(widgetValue(def, node.widgets, 'title'), '') || nodeTitle(ctx, node.id),
          value: v,
          open: widgetValue(def, node.widgets, 'openWhenDone') !== false,
        });
      completeExec(ctx, x, v ? { value: v } : {});
      return;
    }
    case 'notify': {
      const v = first('value');
      ctx.effects.push({
        type: 'notify',
        level: widgetValue(def, node.widgets, 'level') === 'warning' ? 'warning' : 'info',
        title: str(widgetValue(def, node.widgets, 'title'), 'Workflow update'),
        body: `${ctx.wf.name}: ${nodeTitle(ctx, node.id)}`,
      });
      completeExec(ctx, x, v ? { value: v } : {});
      return;
    }
    case 'approval': {
      x.status = 'waiting-user';
      addNeed(ctx, {
        kind: 'approval',
        key: x.key,
        text: str(widgetValue(def, node.widgets, 'title'), 'Approve the document'),
      });
      log(ctx, 'Waiting for your approval', x.key);
      ctx.effects.push({
        type: 'notify',
        level: 'warning',
        title: `${ctx.wf.name}: approval needed`,
        body: str(widgetValue(def, node.widgets, 'title'), 'Approve the document'),
      });
      return;
    }
  }
}

// ── agents ─────────────────────────────────────────────────────────────────────────────────────────────────────

function agentState(ctx: Ctx, key: string, state: WorkflowAgentLive): void {
  const x = ctx.run.executions[key];
  if (!x?.agent) return;
  const before = x.agent.live;
  x.agent.live = state;
  if (state === 'working') {
    x.agent.lastWorkingAt = ctx.now;
    x.agent.idleSince = undefined;
  }
  if (state === 'idle' || state === 'waiting') x.agent.idleSince ??= ctx.now;
  if (state === 'exited') {
    if (x.status === 'running' || x.status === 'starting' || (x.status === 'waiting-user' && !isApprovalExec(ctx, x))) {
      failExec(ctx, x, 'The agent exited before submitting its outputs.');
    }
    return;
  }
  if (before !== state && state === 'idle') deliverIfNeeded(ctx, x);
}

const isApprovalExec = (ctx: Ctx, x: NodeExecution) => nodeById(ctx.wf, x.nodeId)?.type === 'oxy.approval';

/** Types the assignment (first idle) or a pending message (revision, answer, reminder) into an idle agent. */
function deliverIfNeeded(ctx: Ctx, x: NodeExecution): void {
  const a = x.agent;
  if (!a || a.delivering || a.live !== 'idle') return;
  if (x.status !== 'running') return;
  if (!a.delivered) {
    a.delivering = true;
    a.sending = a.pending;
    ctx.effects.push({ type: 'deliver', key: x.key, assignment: true, ...(a.pending ? { text: a.pending } : {}) });
    return;
  }
  if (a.pending) {
    a.delivering = true;
    a.sending = a.pending;
    ctx.effects.push({ type: 'deliver', key: x.key, text: a.pending });
  }
}

function queueMessage(ctx: Ctx, x: NodeExecution, text: string | undefined): void {
  if (!x.agent) return;
  if (text) x.agent.pending = text;
  deliverIfNeeded(ctx, x);
}

function tick(ctx: Ctx): void {
  for (const x of Object.values(ctx.run.executions)) {
    const a = x.agent;
    if (!a) continue;
    if (
      x.status === 'running' &&
      a.live === 'starting' &&
      a.startedAt &&
      ctx.now - a.startedAt > NOT_READY_MS &&
      !a.stuckReported
    ) {
      a.stuckReported = true;
      addNeed(ctx, {
        kind: 'agent-stuck',
        key: x.key,
        text: `${nodeTitle(ctx, x.nodeId)} is not ready after 90 s (a login or trust prompt?). Open its terminal.`,
      });
    }
    if (x.status !== 'running' || !a.delivered || a.delivering || a.live !== 'idle' || a.idleSince === undefined)
      continue;
    if (ctx.now - a.idleSince < REMINDER_IDLE_MS) continue;
    if (ctx.run.needs.some((n) => n.key === x.key && n.kind === 'question')) continue;
    if (a.reminders < MAX_REMINDERS) {
      a.reminders += 1;
      a.idleSince = ctx.now;
      log(ctx, `Reminder ${a.reminders}: no submit yet`, x.key, 'warning');
      a.pending = reminderMessage({ nodeTitle: nodeTitle(ctx, x.nodeId) });
      deliverIfNeeded(ctx, x);
    } else if (!a.fallbackChecked) {
      a.fallbackChecked = true;
      ctx.effects.push({ type: 'check-fallback', key: x.key });
    }
  }
  const max = ctx.wf.settings.maxDurationMin;
  if (
    max &&
    ctx.run.status === 'running' &&
    ctx.run.startedAt &&
    ctx.now - ctx.run.startedAt >= max * 60_000 &&
    !ctx.run.limitAcknowledged
  ) {
    ctx.run.status = 'paused';
    addNeed(ctx, { kind: 'limit', text: `The run reached its time limit (${max} min).` });
  }
}

function submit(
  ctx: Ctx,
  key: string,
  outputs: Record<string, PortValue>,
  summary: string,
  outcome: string | undefined,
  fromFile: boolean,
): string | undefined {
  const x = ctx.run.executions[key];
  if (!x) return 'Unknown node.';
  if (x.status !== 'running' && x.status !== 'waiting-user') return 'This node is not waiting for a submit.';
  x.summary = summary;
  dropNeeds(ctx, (n) => n.key === key && n.kind !== 'question');
  log(ctx, `${fromFile ? 'Accepted from file' : 'Submitted'}: ${summary.slice(0, 200)}`, key);
  completeExec(ctx, x, outputs, outcome);
  if (x.agent) {
    x.agent.pending = undefined;
    x.agent.reminders = 0;
  }
  // A revision requested at an approval: the approval asks again with the new document.
  if (x.revisionFor) {
    const ax = ctx.run.executions[x.revisionFor];
    x.revisionFor = undefined;
    if (ax && ax.status === 'waiting-user') {
      const node = nodeById(ctx.wf, ax.nodeId)!;
      const def = ctx.catalog.get(node.type)!;
      const r = resolveInput(ctx, node, inputDef(def, 'document')!, ax.iteration);
      if (!r.pending) ax.inputs['document'] = r.values;
      addNeed(ctx, {
        kind: 'approval',
        key: ax.key,
        text: str(widgetValue(def, node.widgets, 'title'), 'Approve'),
      });
      ctx.effects.push({
        type: 'notify',
        level: 'warning',
        title: `${ctx.wf.name}: approval needed`,
        body: 'The revised document is ready.',
      });
    }
  }
  if (x.agent && !keepAgent(ctx, x)) ctx.effects.push({ type: 'stop-agent', key, close: false });
  return;
}

/** Whether an agent stays alive after its node is done (an approval may ask it to revise; a node continues it). */
function keepAgent(ctx: Ctx, x: NodeExecution): boolean {
  const consumers = linksFrom(ctx.wf, x.nodeId).map((l) => nodeById(ctx.wf, l.to[0]));
  if (consumers.some((n) => n?.type === 'oxy.approval' && n.mode === 'active')) return true;
  const root = x.agent?.sessionRoot ?? x.nodeId;
  return ctx.wf.nodes.some((n) => n.session?.continueFrom === root && n.mode === 'active');
}

function approval(
  ctx: Ctx,
  key: string,
  decision: 'approve' | 'changes' | 'reject',
  comment: string,
  content: string | undefined,
): string | undefined {
  const x = ctx.run.executions[key];
  if (!x || x.status !== 'waiting-user' || !isApprovalExec(ctx, x)) return 'Nothing to approve here.';
  if (x.revisionFor || Object.values(ctx.run.executions).some((y) => y.revisionFor === key))
    return 'The document is being revised.';
  const node = nodeById(ctx.wf, x.nodeId)!;
  const def = ctx.catalog.get(node.type)!;
  const doc = x.inputs['document']?.[0];
  if (decision === 'approve') {
    if (!doc) return 'There is no document.';
    const edited = content !== undefined && content !== (doc.content ?? doc.text ?? '');
    const approved: PortValue = {
      ...doc,
      ...(edited ? { content, file: undefined, meta: { ...doc.meta, edited: true } } : {}),
      from: x.key,
      producedAt: ctx.now,
    };
    dropNeeds(ctx, (n) => n.key === key && n.kind === 'approval');
    log(ctx, edited ? 'Approved (edited by you)' : 'Approved', key);
    completeExec(
      ctx,
      x,
      { approved, feedback: { type: 'TEXT', text: comment, producedAt: ctx.now, from: x.key } },
      edited ? 'approved (edited)' : 'approved',
    );
    return;
  }
  if (decision === 'reject') {
    dropNeeds(ctx, (n) => n.key === key && n.kind === 'approval');
    log(ctx, `Rejected${comment ? `: ${comment}` : ''}`, key, 'warning');
    if (widgetValue(def, node.widgets, 'onReject') === 'fail') failExec(ctx, x, 'Rejected by you.');
    else apply(ctx, { type: 'stop' });
    return;
  }
  // Request changes: the producing agent revises in its own session.
  const link = linksInto(ctx.wf, node.id, 'document').find((l) => !l.carried);
  const producerKey = doc?.from;
  const producer = producerKey ? ctx.run.executions[producerKey] : undefined;
  if (!link || !producer?.agent) return 'Request changes needs an agent node that produced the document.';
  dropNeeds(ctx, (n) => n.key === key && n.kind === 'approval');
  producer.revisions += 1;
  producer.revisionFor = key;
  producer.outcome = undefined;
  producer.endedAt = undefined;
  const message = revisionMessage(comment);
  log(ctx, `Changes requested: ${comment.slice(0, 200)}`, key);
  if (producer.agent.live && producer.agent.live !== 'exited' && producer.agent.terminalId) {
    producer.status = 'running';
    producer.agent.idleSince = undefined;
    queueMessage(ctx, producer, message);
  } else {
    producer.status = 'starting';
    producer.agent.delivered = false;
    producer.agent.pending = message;
    ctx.effects.push({
      type: 'start-agent',
      key: producer.key,
      ...(producer.agent.cliSessionId ? { resumeSessionId: producer.agent.cliSessionId } : {}),
    });
  }
  return;
}

// ── completion, failure, retry ─────────────────────────────────────────────────────────────────────────────────

function completeExec(ctx: Ctx, x: NodeExecution, outputs: Record<string, PortValue>, outcome?: string): void {
  x.status = 'done';
  x.endedAt = ctx.now;
  x.error = undefined;
  x.outputs = Object.fromEntries(
    Object.entries(outputs).map(([k, v]) => [k, { ...v, from: v.from ?? x.key, producedAt: v.producedAt || ctx.now }]),
  );
  x.outcome = outcome ?? defaultOutcome(x.outputs);
  const node = nodeById(ctx.wf, x.nodeId);
  if (node?.type === 'oxy.summary' && x.outputs['summary'])
    ctx.run.results = [
      ...ctx.run.results.filter((r) => r.nodeId !== node.id),
      { nodeId: node.id, title: nodeTitle(ctx, node.id), value: x.outputs['summary'], open: true },
    ];
}

export function defaultOutcome(outputs: Record<string, PortValue>): string | undefined {
  for (const v of Object.values(outputs)) {
    if (v.type === 'REVIEW') {
      const findings = Array.isArray(v.meta?.['findings']) ? (v.meta['findings'] as unknown[]).length : 0;
      return `${str(v.meta?.['verdict'], '?')}${findings ? ` · ${findings} finding${findings === 1 ? '' : 's'}` : ''}`;
    }
  }
  for (const v of Object.values(outputs)) {
    if (v.type === 'CHANGESET' && v.changeset)
      return `${v.changeset.files.length} file${v.changeset.files.length === 1 ? '' : 's'} +${v.changeset.stat.add} −${v.changeset.stat.del}`;
    if (v.type === 'COMMIT') return `commit ${str(v.meta?.['sha'], '').slice(0, 8)}`;
  }
  return undefined;
}

function failExec(ctx: Ctx, x: NodeExecution, error: string): void {
  x.status = 'failed';
  x.error = error;
  x.endedAt = ctx.now;
  if (x.agent) x.agent.delivering = false;
  dropNeeds(ctx, (n) => n.key === x.key && n.kind !== 'node-failed');
  addNeed(ctx, { kind: 'node-failed', key: x.key, text: `${nodeTitle(ctx, x.nodeId)} failed: ${error}` });
  log(ctx, `Failed: ${error}`, x.key, 'error');
  ctx.effects.push({
    type: 'notify',
    level: 'error',
    title: `${ctx.wf.name}: ${nodeTitle(ctx, x.nodeId)} failed`,
    body: error.slice(0, 200),
  });
}

function retry(ctx: Ctx, key: string | undefined): string | undefined {
  const { run } = ctx;
  if (!['running', 'paused', 'failed', 'stopped', 'interrupted'].includes(run.status))
    return 'The run cannot be retried now.';
  const targets = Object.values(run.executions).filter(
    (x) => (key ? x.key === key : false) || x.status === 'stopped' || (!key && x.status === 'failed'),
  );
  if (key && !run.executions[key]) return 'Unknown node.';
  if (key && !['failed', 'stopped', 'waiting-user'].includes(run.executions[key]!.status))
    return 'Only a failed, stopped or stuck node can be retried.';
  for (const x of targets) {
    if (isApprovalExec(ctx, x) && x.status === 'waiting-user') continue;
    if (x.agent && (x.agent.costUsd || x.agent.tokens))
      run.retiredUsage = [
        ...(run.retiredUsage ?? []),
        { costUsd: x.agent.costUsd ?? 0, tokens: x.agent.tokens ?? 0, sessions: x.agent.usedSessions ?? [] },
      ];
    // The producer of a revision starts over: its approval is created again with the new document.
    if (x.revisionFor) {
      const ax = run.executions[x.revisionFor];
      if (ax && ax.status === 'waiting-user') {
        delete run.executions[ax.key];
        dropNeeds(ctx, (n) => n.key === ax.key);
      }
    }
    run.retried = { ...run.retried, [x.key]: x.attempts };
    if (x.agent?.cliSessionId) run.resumeSessions = { ...run.resumeSessions, [x.key]: x.agent.cliSessionId };
    if (x.agent?.terminalId) ctx.effects.push({ type: 'stop-agent', key: x.key, close: true });
    delete run.executions[x.key];
    dropNeeds(ctx, (n) => n.key === x.key);
  }
  if (run.status !== 'running' && run.status !== 'paused') {
    run.status = 'running';
    run.endedAt = undefined;
    run.error = undefined;
  }
  log(ctx, key ? `Retrying ${nodeTitle(ctx, run.executions[key]?.nodeId ?? key.split('#')[0]!)}` : 'Retrying');
  return;
}

function skip(ctx: Ctx, key: string): string | undefined {
  const x = ctx.run.executions[key];
  if (!x || !['failed', 'waiting-user', 'stopped'].includes(x.status))
    return 'Only a failed or stuck node can be skipped.';
  const node = nodeById(ctx.wf, x.nodeId)!;
  const outputs = bypassOutputs(ctx, node, x.inputs);
  x.status = 'bypassed';
  x.outputs = outputs;
  x.endedAt = ctx.now;
  x.error = undefined;
  if (x.agent?.terminalId) ctx.effects.push({ type: 'stop-agent', key, close: false });
  dropNeeds(ctx, (n) => n.key === key);
  log(ctx, 'Bypassed by you; the run continues', key, 'warning');
  // A skipped revision: the approval asks again about the document it has.
  if (x.revisionFor) {
    const ax = ctx.run.executions[x.revisionFor];
    x.revisionFor = undefined;
    if (ax && ax.status === 'waiting-user') {
      const anode = nodeById(ctx.wf, ax.nodeId)!;
      const adef = ctx.catalog.get(anode.type)!;
      addNeed(ctx, { kind: 'approval', key: ax.key, text: str(widgetValue(adef, anode.widgets, 'title'), 'Approve') });
    }
  }
  if (ctx.run.status === 'failed') {
    ctx.run.status = 'running';
    ctx.run.endedAt = undefined;
    ctx.run.error = undefined;
  }
  return;
}

function checkCompletion(ctx: Ctx): void {
  const { run } = ctx;
  if (run.status !== 'running') return;
  const xs = Object.values(run.executions);
  if (xs.some((x) => !isFinishedNodeStatus(x.status) && x.status !== 'failed' && x.status !== 'stopped')) return;
  if (Object.values(run.loops).some((l) => l.asking)) return;
  const failed = xs.filter((x) => x.status === 'failed' || x.status === 'stopped');
  if (failed.length) {
    finishRun(ctx, 'failed', `${failed.length} node${failed.length === 1 ? '' : 's'} failed.`);
    return;
  }
  finishRun(ctx, 'done');
}

function finishRun(ctx: Ctx, status: 'done' | 'failed' | 'stopped', error?: string): void {
  const { run } = ctx;
  run.status = status;
  run.endedAt = ctx.now;
  if (error) run.error = error;
  if (status !== 'failed') run.needs = [];
  else run.needs = run.needs.filter((n) => n.kind === 'node-failed');
  keepDocuments(ctx);
  ctx.effects.push({ type: 'stop-all' });
  ctx.effects.push({
    type: 'finish',
    outcome: status === 'done' ? 'success' : status === 'failed' ? 'failure' : 'stopped',
  });
  const skipped = Object.values(run.executions).filter((x) => x.status === 'skipped' && x.reason !== 'Loop done');
  log(
    ctx,
    status === 'done'
      ? `Run finished${skipped.length ? ` (${skipped.length} node${skipped.length === 1 ? '' : 's'} skipped)` : ''}`
      : status === 'stopped'
        ? 'Run stopped'
        : `Run failed: ${error ?? ''}`,
    undefined,
    status === 'done' ? 'info' : status === 'stopped' ? 'warning' : 'error',
  );
  ctx.effects.push({
    type: 'notify',
    level: status === 'done' ? 'info' : status === 'stopped' ? 'warning' : 'error',
    title: `${ctx.wf.name}: ${status === 'done' ? 'finished' : status}`,
    body: error ?? (status === 'done' ? 'The workflow run finished.' : 'The workflow run ended.'),
  });
}

/** Documents of `keep` outputs (latest per node and port) go to the run history (capped). */
function keepDocuments(ctx: Ctx): void {
  const docs = new Map<string, { nodeId: string; port: string; title: string; content: string }>();
  const xs = Object.values(ctx.run.executions).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  for (const x of xs) {
    const node = nodeById(ctx.wf, x.nodeId);
    const def = node ? ctx.catalog.get(node.type) : undefined;
    if (!def || x.status !== 'done') continue;
    for (const p of def.outputs) {
      const v = x.outputs[p.name];
      if (!p.keep || !v?.content) continue;
      docs.set(`${x.nodeId}/${p.name}`, {
        nodeId: x.nodeId,
        port: p.name,
        title: `${nodeTitle(ctx, x.nodeId)} · ${p.label}`,
        content: v.content,
      });
    }
  }
  let bytes = 0;
  const kept = [];
  for (const d of docs.values()) {
    bytes += d.content.length;
    if (bytes > MAX_HISTORY_BYTES) break;
    kept.push(d);
  }
  ctx.run.history = { documents: kept };
}

// ── small helpers ──────────────────────────────────────────────────────────────────────────────────────────────

export function nodeTitleOf(wf: Workflow, catalog: Catalog, nodeId: string): string {
  const n = nodeById(wf, nodeId);
  return n ? title(n, catalog) : nodeId;
}

const nodeTitle = (ctx: Ctx, nodeId: string) => nodeTitleOf(ctx.wf, ctx.catalog, nodeId);

function log(ctx: Ctx, text: string, key?: string, level: RunEvent['level'] = 'info'): void {
  const { run } = ctx;
  run.eventCount += 1;
  run.events.push({ id: run.eventCount, at: ctx.now, text, level, ...(key ? { key } : {}) });
  if (run.events.length > MAX_EVENTS) run.events = run.events.slice(-MAX_EVENTS);
}

interface NeedInput {
  kind: Need['kind'];
  text: string;
  key?: string;
  groupId?: string;
  id?: string;
}

function addNeed(ctx: Ctx, need: NeedInput): void {
  const id = need.id ?? `${need.kind}:${need.key ?? need.groupId ?? ''}:${ctx.run.eventCount}`;
  ctx.run.needs = [
    ...ctx.run.needs.filter((n) => !(n.kind === need.kind && n.key === need.key && n.groupId === need.groupId)),
    { ...need, id, at: ctx.now },
  ];
}

function dropNeeds(ctx: Ctx, match: (n: Need) => boolean): void {
  ctx.run.needs = ctx.run.needs.filter((n) => !match(n));
}

/** Whether a link would be accepted (re-exported for the editor). */
export const linkCompatible = (from: PortType, to: PortType): boolean => canConnect(from, to).ok;
