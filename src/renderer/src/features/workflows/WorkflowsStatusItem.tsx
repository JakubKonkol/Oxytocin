import { Network } from 'lucide-react';
import { useMemo } from 'react';
import { isActiveRunStatus, type WorkflowRun } from '@shared/workflows/schema';
import { useProjectsStore } from '../../stores/projects-store';
import { formatCost } from './run-model';
import { showWorkflows } from './workflows-actions';
import { useWorkflowsStore } from './workflows-store';

/** Things active runs wait for from the user (approvals, questions, failures, limits). */
export function workflowNeedsCount(runs: Record<string, WorkflowRun>): number {
  let n = 0;
  for (const r of Object.values(runs)) if (isActiveRunStatus(r.status)) n += r.needs.length;
  return n;
}

export const useWorkflowNeedsCount = () => useWorkflowsStore((s) => workflowNeedsCount(s.runs));

/** The oldest active run that waits for the user (Ctrl+Shift+J after waiting agents). */
export function firstWorkflowNeed(runs: Record<string, WorkflowRun>): { projectId: string; runId: string } | null {
  const waiting = Object.values(runs)
    .filter((r) => isActiveRunStatus(r.status) && r.needs.length > 0)
    .sort((a, b) => a.createdAt - b.createdAt);
  return waiting[0] ? { projectId: waiting[0].projectId, runId: waiting[0].id } : null;
}

/** Status bar: "▶ Feature · running · $0.84 · 1 needs you" while a run is active; opens it. */
export function WorkflowsStatusItem() {
  const runs = useWorkflowsStore((s) => s.runs);
  const activeProject = useProjectsStore((s) => s.activeId);
  const run = useMemo(() => {
    const active = Object.values(runs)
      .filter((r) => isActiveRunStatus(r.status))
      .sort((a, b) => b.createdAt - a.createdAt);
    return active.find((r) => r.needs.length > 0) ?? active.find((r) => r.projectId === activeProject) ?? active[0];
  }, [runs, activeProject]);
  if (!run) return null;
  const needs = workflowNeedsCount(runs);
  return (
    <button
      type="button"
      data-testid="status-workflows"
      className="flex items-center gap-1 hover:text-fg"
      title="Open the run"
      onClick={() => void showWorkflows(run.projectId, run.id)}
    >
      <Network size={12} className="text-accent" />
      <span>
        {run.workflow.name} · {run.status}
        {run.costUsd ? ` · ${formatCost(run.costUsd)}` : ''}
      </span>
      {needs > 0 && (
        <span className="text-warning">
          · {needs} need{needs === 1 ? 's' : ''} you
        </span>
      )}
    </button>
  );
}
