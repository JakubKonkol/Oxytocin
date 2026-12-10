import type { Catalog } from '@shared/workflows/catalog';
import { nodeTitleOf } from '@shared/workflows/engine';
import type {
  AgentSpec,
  NodeExecution,
  NodeStatus,
  RunStatus,
  Workflow,
  WorkflowNode,
  WorkflowRun,
} from '@shared/workflows/schema';
import { resolveAgent } from '@shared/workflows/validate';

/** Pure helpers for run mode (node states, labels). */

/**
 * The execution of a node to show: the highest iteration of a loop node, unless it was skipped (the loop ended
 * before it) and an earlier one ran.
 */
export function latestExec(run: WorkflowRun, nodeId: string): NodeExecution | undefined {
  let best: NodeExecution | undefined;
  for (const x of Object.values(run.executions)) {
    if (x.nodeId !== nodeId) continue;
    if (!best) best = x;
    else if ((best.status === 'skipped') !== (x.status === 'skipped')) best = x.status === 'skipped' ? best : x;
    else if ((x.iteration ?? 0) > (best.iteration ?? 0)) best = x;
  }
  return best;
}

export const execsOf = (run: WorkflowRun, nodeId: string): NodeExecution[] =>
  Object.values(run.executions)
    .filter((x) => x.nodeId === nodeId)
    .sort((a, b) => (a.iteration ?? 0) - (b.iteration ?? 0));

export const NODE_STATUS_LABELS: Record<NodeStatus, string> = {
  pending: 'queued',
  ready: 'queued',
  starting: 'starting',
  running: 'running',
  'waiting-user': 'waiting for you',
  done: 'done',
  failed: 'failed',
  bypassed: 'bypassed',
  muted: 'muted',
  skipped: 'skipped',
  stopped: 'stopped',
};

export type StatusTone = 'neutral' | 'active' | 'warning' | 'success' | 'danger';

export function statusTone(s: NodeStatus | undefined): StatusTone {
  switch (s) {
    case 'starting':
    case 'running':
      return 'active';
    case 'waiting-user':
      return 'warning';
    case 'done':
      return 'success';
    case 'failed':
    case 'stopped':
      return 'danger';
    default:
      return 'neutral';
  }
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  preparing: 'Preparing',
  running: 'Running',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted',
};

export function runTitle(run: WorkflowRun): string {
  const d = new Date(run.startedAt ?? run.createdAt);
  return `${run.workflow.name} · ${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export const execTitle = (run: WorkflowRun, catalog: Catalog, x: NodeExecution): string =>
  `${nodeTitleOf(run.workflow, catalog, x.nodeId)}${x.iteration ? ` #${x.iteration}` : ''}`;

export function formatCost(usd: number | undefined): string {
  if (!usd) return '';
  return usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * The command lines a run adds to its agents' CLIs (custom commands, extra arguments), by node. A workflow file can
 * come from anyone (import): the run dialog shows them before anything runs.
 */
export function customCommands(
  wf: Workflow,
  agentNodes: readonly WorkflowNode[],
  overrides: Record<string, AgentSpec>,
): { node: WorkflowNode; text: string }[] {
  return agentNodes.flatMap((n) => {
    const spec = overrides[n.id] ?? resolveAgent(wf, n);
    const parts = [
      ...(spec.launch === 'custom' && spec.customCommand ? [spec.customCommand] : []),
      ...(spec.extraArgs?.length ? [`extra arguments: ${spec.extraArgs.join(' ')}`] : []),
    ];
    return parts.length ? [{ node: n, text: parts.join(' · ') }] : [];
  });
}
