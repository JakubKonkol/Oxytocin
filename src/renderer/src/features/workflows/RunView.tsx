import {
  ArrowLeft,
  ClipboardCopy,
  FileCheck2,
  FolderOpen,
  NotebookPen,
  Pause,
  Play,
  RotateCcw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';
import { withScratchpadText } from '@shared/domain/ui-state';
import type { Catalog } from '@shared/workflows/catalog';
import { nodeTitleOf } from '@shared/workflows/engine';
import { isActiveRunStatus, type Need, type NodeExecution, type WorkflowRun } from '@shared/workflows/schema';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { confirmDialog } from '../../stores/dialog-store';
import { useUiStore } from '../../stores/ui-store';
import { Button } from '../../ui/Button';
import { notify } from '../../ui/Toast';
import { Markdown, useNow } from '../ensemble/ui';
import { ApprovalDialog } from './ApprovalDialog';
import { NodeDrawer, runCommand } from './NodeDrawer';
import { formatCost, formatElapsed, RUN_STATUS_LABELS, runTitle } from './run-model';
import { WorkflowCanvas } from './WorkflowCanvas';
import { errorText } from './workflows-actions';
import { useWorkflowsStore } from './workflows-store';

const NO_PROBLEMS: never[] = [];

function statusClass(run: WorkflowRun): string {
  switch (run.status) {
    case 'done':
      return 'text-success';
    case 'failed':
    case 'stopped':
    case 'interrupted':
      return 'text-danger';
    case 'paused':
      return 'text-warning';
    default:
      return 'text-accent';
  }
}

/** One thing the run waits for, with its actions. */
function NeedRow({
  run,
  need,
  catalog,
  onApprove,
}: {
  run: WorkflowRun;
  need: Need;
  catalog: Catalog;
  onApprove: (key: string) => void;
}) {
  const [answer, setAnswer] = useState('');
  const x = need.key ? run.executions[need.key] : undefined;
  let actions: ReactNode = null;
  switch (need.kind) {
    case 'approval':
      actions = need.key && (
        <Button size="sm" variant="primary" data-testid="wf-need-review" onClick={() => onApprove(need.key!)}>
          <FileCheck2 size={12} /> Review
        </Button>
      );
      break;
    case 'question':
      actions = (
        <form
          className="flex min-w-0 flex-1 gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!answer.trim()) return;
            void ipc
              .invoke('workflows:answer', { runId: run.id, questionId: need.id, answer: answer.trim() })
              .then((r) => (r.error ? notify('warning', r.error) : setAnswer('')))
              .catch((err: unknown) => notify('error', errorText(err)));
          }}
        >
          <input
            data-testid="wf-need-answer"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="Your answer"
            className="h-6 min-w-0 flex-1 rounded-badge border border-line bg-input px-2 text-small text-fg"
          />
          <Button size="sm" type="submit" variant="primary" data-testid="wf-need-send" disabled={!answer.trim()}>
            Send
          </Button>
        </form>
      );
      break;
    case 'node-failed':
      actions = need.key && (
        <>
          <Button
            size="sm"
            data-testid="wf-need-retry"
            onClick={() => void runCommand(run.id, { type: 'retry', key: need.key! })}
          >
            <RotateCcw size={12} /> Retry
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void runCommand(run.id, { type: 'skip', key: need.key! })}>
            Skip
          </Button>
        </>
      );
      break;
    case 'loop-limit':
      actions = need.groupId && (
        <>
          {(['one-more', 'continue', 'stop'] as const).map((decision) => (
            <Button
              key={decision}
              size="sm"
              variant={decision === 'one-more' ? 'primary' : 'secondary'}
              data-testid={`wf-need-loop-${decision}`}
              onClick={() =>
                void ipc
                  .invoke('workflows:loopDecision', { runId: run.id, groupId: need.groupId!, decision })
                  .then((r) => r.error && notify('warning', r.error))
                  .catch((err: unknown) => notify('error', errorText(err)))
              }
            >
              {decision === 'one-more' ? 'One more round' : decision === 'continue' ? 'Continue' : 'Stop'}
            </Button>
          ))}
        </>
      );
      break;
    case 'agent-stuck':
    case 'delivery-failed':
      actions = need.key && (
        <>
          <Button size="sm" onClick={() => useWorkflowsStore.getState().setDrawer(run.id, need.key!)}>
            Open terminal
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void runCommand(run.id, { type: 'remind', key: need.key! })}>
            Remind
          </Button>
        </>
      );
      break;
    case 'limit':
      actions = (
        <>
          <Button size="sm" onClick={() => void runCommand(run.id, { type: 'continue-limit' })}>
            Continue anyway
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void runCommand(run.id, { type: 'stop' })}>
            Stop
          </Button>
        </>
      );
      break;
  }
  return (
    <div
      className="flex min-w-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-3 py-1.5 text-small"
      data-testid="wf-need"
      data-kind={need.kind}
    >
      <span className="flex-none font-semibold text-warning">
        {x ? nodeTitleOf(run.workflow, catalog, x.nodeId) : 'Run'}
      </span>
      <span className="min-w-0 flex-1 truncate text-fg" title={need.text}>
        {need.text}
      </span>
      {actions}
    </div>
  );
}

function ResultsPanel({ run, onClose }: { run: WorkflowRun; onClose: () => void }) {
  const docs = run.results.filter((r) => r.open);
  if (!docs.length) return null;
  const text = docs.map((r) => r.value.content ?? r.value.text ?? '').join('\n\n');
  return (
    <div
      className="absolute inset-y-0 right-0 z-10 flex w-[clamp(min(100%,360px),55%,560px)] flex-col border-l border-line bg-surface shadow-elevated"
      data-testid="wf-results"
    >
      <div className="flex flex-none items-center gap-2 border-b border-line-subtle px-3 py-2">
        <span className="min-w-0 flex-1 truncate font-medium text-fg">Results</span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void navigator.clipboard.writeText(text).then(() => notify('success', 'Copied'))}
        >
          <ClipboardCopy size={12} /> Copy
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="wf-results-to-scratchpad"
          onClick={() => {
            const ui = useUiStore.getState();
            ui.setScratchpad(withScratchpadText(ui.state.scratchpad, run.projectId, text));
            notify('success', 'Copied to the scratchpad');
          }}
        >
          <NotebookPen size={12} /> Copy to scratchpad
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Close the results"
          data-testid="wf-results-close"
          onClick={onClose}
        >
          <X size={12} />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {docs.map((r, i) => (
          <section key={i} className="mb-4">
            {docs.length > 1 && <h3 className="oxy-label mb-1">{r.title}</h3>}
            {r.value.content !== undefined ? (
              <Markdown text={r.value.content} />
            ) : (
              <pre className="font-mono text-small whitespace-pre-wrap text-fg">{r.value.text}</pre>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

/** The run's elapsed time: its own clock, so only this text re-renders every second. */
function Elapsed({ run }: { run: WorkflowRun }) {
  const now = useNow(isActiveRunStatus(run.status));
  const elapsed = run.startedAt ? (run.endedAt ?? now) - run.startedAt : 0;
  return elapsed > 0 ? <span className="flex-none text-small text-fg-muted">{formatElapsed(elapsed)}</span> : null;
}

/** Run mode: the frozen workflow with live node states, the needs bar, the node drawer and the results (ui.md §9). */
export function RunView({ run, catalog }: { run: WorkflowRun; catalog: Catalog }) {
  const active = isActiveRunStatus(run.status);
  const drawerKey = useWorkflowsStore((s) => s.drawer[run.id] ?? null);
  const [approval, setApproval] = useState<string | null>(null);
  const [resultsClosed, setResultsClosed] = useState(false);
  const back = () => useWorkflowsStore.getState().showRun(run.projectId, null);
  const approvalExec = approval ? run.executions[approval] : undefined;
  // The dialog belongs to one wait: once the node stops waiting (decided elsewhere), it does not open again by itself.
  if (approval && approvalExec?.status !== 'waiting-user') setApproval(null);

  const runId = run.id;
  const needs = run.needs;
  const openExec = useCallback((key: string) => useWorkflowsStore.getState().setDrawer(runId, key), [runId]);
  const nodeActions = useCallback(
    (_nodeId: string, x: NodeExecution | undefined) => {
      if (!x || !active) return null;
      if (x.status === 'waiting-user' && needs.some((n) => n.kind === 'approval' && n.key === x.key))
        return (
          <Button
            size="sm"
            variant="primary"
            className="nodrag self-start"
            data-testid="wf-node-review"
            onClick={(e) => {
              e.stopPropagation();
              setApproval(x.key);
            }}
          >
            Review
          </Button>
        );
      if (x.status === 'failed')
        return (
          <Button
            size="sm"
            className="nodrag self-start"
            onClick={(e) => {
              e.stopPropagation();
              void runCommand(runId, { type: 'retry', key: x.key });
            }}
          >
            <RotateCcw size={12} /> Retry
          </Button>
        );
      return null;
    },
    [active, needs, runId],
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="wf-run-view"
      data-run-id={run.id}
      data-status={run.status}
    >
      <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-subtle px-3 py-1.5 [&_button]:flex-none [&_button]:whitespace-nowrap">
        <Button size="sm" variant="ghost" data-testid="wf-run-back" onClick={back} title="Back to the editor">
          <ArrowLeft size={12} /> Edit workflow
        </Button>
        <span className="min-w-16 truncate font-medium text-fg">{runTitle(run)}</span>
        <span className={cn('flex-none text-small font-semibold', statusClass(run))} data-testid="wf-run-status">
          {RUN_STATUS_LABELS[run.status]}
        </span>
        <Elapsed run={run} />
        {run.costUsd ? (
          <span className="flex-none text-small text-fg-muted" data-testid="wf-run-cost">
            {formatCost(run.costUsd)}
          </span>
        ) : null}
        <span className="min-w-0 flex-1" />
        {run.status === 'running' && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="wf-run-pause"
            onClick={() => void runCommand(run.id, { type: 'pause' })}
          >
            <Pause size={12} /> Pause
          </Button>
        )}
        {run.status === 'paused' && (
          <Button size="sm" data-testid="wf-run-resume" onClick={() => void runCommand(run.id, { type: 'resume' })}>
            <Play size={12} /> Resume
          </Button>
        )}
        {active && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="wf-run-stop"
            onClick={() =>
              void confirmDialog({
                title: 'Stop this run?',
                description: 'Its agents are closed. Changes they already made stay in the working tree.',
                confirmLabel: 'Stop',
                destructive: true,
              }).then((ok) => (ok ? runCommand(run.id, { type: 'stop' }) : undefined))
            }
          >
            <Square size={12} /> Stop
          </Button>
        )}
        {(run.status === 'failed' || run.status === 'stopped' || run.status === 'interrupted') && (
          <Button
            size="sm"
            data-testid="wf-run-retry"
            title="Runs the failed and stopped nodes again (Claude Code sessions are resumed)"
            onClick={() => void runCommand(run.id, { type: 'retry' })}
          >
            <RotateCcw size={12} /> {run.status === 'interrupted' ? 'Continue' : 'Retry'}
          </Button>
        )}
        {!run.filesRemoved && (
          <Button
            size="sm"
            variant="ghost"
            title="Open the run's files (.oxy/workflows)"
            onClick={() =>
              void ipc
                .invoke('workflows:openRunFolder', { runId: run.id })
                .catch((e: unknown) => notify('error', errorText(e)))
            }
          >
            <FolderOpen size={12} /> Files
          </Button>
        )}
        {!active && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="wf-run-delete"
            aria-label="Delete this run"
            onClick={() =>
              void confirmDialog({
                title: 'Delete this run?',
                description: 'Its history and its files in .oxy/workflows are removed.',
                confirmLabel: 'Delete',
                destructive: true,
              }).then((ok) =>
                ok
                  ? ipc
                      .invoke('workflows:runDelete', { runId: run.id })
                      .catch((e: unknown) => notify('error', errorText(e)))
                  : undefined,
              )
            }
          >
            <Trash2 size={12} />
          </Button>
        )}
      </div>
      {run.error && (
        <div
          className="flex-none border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-small text-danger"
          data-testid="wf-run-error"
        >
          {run.error}
        </div>
      )}
      {run.needs.map((n) => (
        <NeedRow key={n.id} run={run} need={n} catalog={catalog} onApprove={setApproval} />
      ))}
      <div className="relative min-h-0 flex-1">
        <WorkflowCanvas
          testId="wf-run-canvas"
          wf={run.workflow}
          catalog={catalog}
          run={run}
          problems={NO_PROBLEMS}
          readOnly
          onOpenExec={openExec}
          nodeActions={nodeActions}
        />
        {drawerKey ? (
          <NodeDrawer key={drawerKey} run={run} execKey={drawerKey} catalog={catalog} />
        ) : (
          !active && !resultsClosed && <ResultsPanel run={run} onClose={() => setResultsClosed(true)} />
        )}
      </div>
      {approval && approvalExec?.status === 'waiting-user' && (
        <ApprovalDialog run={run} execKey={approval} catalog={catalog} onClose={() => setApproval(null)} />
      )}
    </div>
  );
}
