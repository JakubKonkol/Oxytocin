import { BellRing, PanelTopOpen, RotateCcw, SkipForward, X } from 'lucide-react';
import { useState } from 'react';
import { agentChoiceLabel } from '@shared/workflows/agent-choices';
import type { Catalog } from '@shared/workflows/catalog';
import { inputDef, outputDef } from '@shared/workflows/graph';
import { isActiveRunStatus, type WorkflowRun } from '@shared/workflows/schema';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { useTerminalsStore } from '../../stores/terminals-store';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { notify } from '../../ui/Toast';
import { revealTerminal } from '../attention/reveal';
import { useNow } from '../ensemble/ui';
import { TerminalView } from '../terminals/TerminalView';
import { useAiAgentsState } from './agent-picker';
import { PortValueView } from './parts';
import { execsOf, execTitle, formatCost, formatElapsed, NODE_STATUS_LABELS } from './run-model';
import { errorText } from './workflows-actions';
import { useWorkflowsStore } from './workflows-store';

type Tab = 'overview' | 'inputs' | 'outputs' | 'terminal' | 'events';
const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'inputs', label: 'Inputs' },
  { id: 'outputs', label: 'Outputs' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'events', label: 'Events' },
];

export async function runCommand(
  runId: string,
  command:
    | { type: 'pause' | 'resume' | 'stop' | 'continue-limit' }
    | { type: 'retry'; key?: string }
    | { type: 'skip' | 'remind'; key: string },
): Promise<void> {
  try {
    const r = await ipc.invoke('workflows:command', { runId, command });
    if (r.error) notify('warning', r.error);
  } catch (e) {
    notify('error', errorText(e));
  }
}

/** One execution of a node in run mode: what it got, what it produced, its terminal and timeline (ui.md §10). */
export function NodeDrawer({ run, execKey, catalog }: { run: WorkflowRun; execKey: string; catalog: Catalog }) {
  const x = run.executions[execKey];
  const [tab, setTab] = useState<Tab>(x?.agent ? 'terminal' : 'outputs');
  const terminalId = x?.agent?.terminalId;
  const terminal = useTerminalsStore((s) => (terminalId ? s.terminals[terminalId] : undefined));
  const running = x?.status === 'running' || x?.status === 'starting';
  const now = useNow(running);
  const aiState = useAiAgentsState();
  const close = () => useWorkflowsStore.getState().setDrawer(run.id, null);
  if (!x) return null;
  const node = run.workflow.nodes.find((n) => n.id === x.nodeId);
  const def = node ? catalog.get(node.type) : undefined;
  const active = isActiveRunStatus(run.status);
  const iterations = execsOf(run, x.nodeId);
  const events = run.events.filter((e) => e.key === execKey);
  const spec = x.agent?.spec;
  return (
    <div
      className="absolute inset-y-0 right-0 z-20 flex w-[clamp(min(100%,360px),62%,760px)] flex-col border-l border-line bg-surface shadow-elevated"
      data-testid="wf-drawer"
      data-key={execKey}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !(e.target as HTMLElement).closest('.xterm')) close();
      }}
    >
      <div className="flex flex-none items-center gap-2 border-b border-line-subtle px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-fg">{execTitle(run, catalog, x)}</span>
          <span className="truncate text-small text-fg-muted" data-testid="wf-drawer-status">
            {NODE_STATUS_LABELS[x.status]}
            {x.startedAt ? ` · ${formatElapsed((x.endedAt ?? now) - x.startedAt)}` : ''}
            {x.agent?.costUsd ? ` · ${formatCost(x.agent.costUsd)}` : ''}
            {spec ? ` · ${agentChoiceLabel(aiState, spec)}${spec.model ? ` · ${spec.model}` : ''}` : ''}
          </span>
        </div>
        {iterations.length > 1 && (
          <select
            aria-label="Iteration"
            className="h-6 rounded-badge border border-line bg-input px-1 text-small text-fg"
            value={execKey}
            onChange={(e) => useWorkflowsStore.getState().setDrawer(run.id, e.target.value)}
          >
            {iterations.map((i) => (
              <option key={i.key} value={i.key}>
                Iteration {i.iteration ?? 1}
              </option>
            ))}
          </select>
        )}
        {active && x.agent && running && (
          <IconButton
            label="Remind the agent to submit"
            icon={<BellRing size={14} />}
            onClick={() => void runCommand(run.id, { type: 'remind', key: execKey })}
          />
        )}
        {active && (x.status === 'failed' || x.status === 'stopped') && (
          <>
            <Button
              size="sm"
              data-testid="wf-drawer-retry"
              onClick={() => void runCommand(run.id, { type: 'retry', key: execKey })}
            >
              <RotateCcw size={12} /> Retry
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void runCommand(run.id, { type: 'skip', key: execKey })}>
              <SkipForward size={12} /> Skip
            </Button>
          </>
        )}
        {terminalId && terminal && (
          <IconButton
            label="Open the terminal as a tab"
            icon={<PanelTopOpen size={14} />}
            onClick={() => {
              close();
              void revealTerminal(run.projectId, terminalId);
            }}
          />
        )}
        <IconButton label="Close (Esc)" data-testid="wf-drawer-close" icon={<X size={14} />} onClick={close} />
      </div>
      <div className="flex flex-none gap-1 border-b border-line-subtle px-2 py-1" role="tablist">
        {TABS.filter((t) => t.id !== 'terminal' || x.agent).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            data-testid={`wf-drawer-tab-${t.id}`}
            onClick={() => setTab(t.id)}
            className={cn(
              'rounded-badge px-2 py-0.5 text-small',
              tab === t.id ? 'bg-focus-tint text-fg' : 'text-fg-secondary hover:bg-card-hover',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className={cn('min-h-0 flex-1', tab === 'terminal' ? '' : 'overflow-auto p-3')}>
        {tab === 'overview' && (
          <dl className="grid grid-cols-[140px_1fr] gap-x-3 gap-y-1.5 text-ui" data-testid="wf-drawer-overview">
            <dt className="text-fg-muted">Node</dt>
            <dd className="text-fg">{def?.title ?? node?.type}</dd>
            {def?.description && (
              <>
                <dt className="text-fg-muted">What it does</dt>
                <dd className="text-fg-secondary">{def.description}</dd>
              </>
            )}
            <dt className="text-fg-muted">Status</dt>
            <dd className="text-fg">{NODE_STATUS_LABELS[x.status]}</dd>
            {x.outcome && (
              <>
                <dt className="text-fg-muted">Outcome</dt>
                <dd className="text-fg">{x.outcome}</dd>
              </>
            )}
            {(x.error || x.reason) && (
              <>
                <dt className="text-fg-muted">{x.error ? 'Error' : 'Reason'}</dt>
                <dd className="whitespace-pre-wrap text-danger">{x.error ?? x.reason}</dd>
              </>
            )}
            {x.summary && (
              <>
                <dt className="text-fg-muted">Summary</dt>
                <dd className="whitespace-pre-wrap text-fg">{x.summary}</dd>
              </>
            )}
            {x.agent?.progress && (
              <>
                <dt className="text-fg-muted">Progress</dt>
                <dd className="text-fg">{x.agent.progress}</dd>
              </>
            )}
            <dt className="text-fg-muted">Attempts</dt>
            <dd className="text-fg">
              {x.attempts}
              {x.revisions ? ` · ${x.revisions} revision${x.revisions === 1 ? '' : 's'}` : ''}
            </dd>
            {x.agent?.tokens ? (
              <>
                <dt className="text-fg-muted">Tokens</dt>
                <dd className="text-fg">{x.agent.tokens.toLocaleString()}</dd>
              </>
            ) : null}
          </dl>
        )}
        {(tab === 'inputs' || tab === 'outputs') && (
          <div className="flex flex-col gap-4">
            {tab === 'inputs'
              ? Object.entries(x.inputs).map(([port, values]) => (
                  <section key={port} className="flex flex-col gap-1.5" data-testid="wf-drawer-input" data-port={port}>
                    <h4 className="oxy-label">
                      {(def && inputDef(def, port)?.label) ?? port}{' '}
                      <span className="font-mono text-fg-muted">{values[0]?.type}</span>
                    </h4>
                    {values.map((v, i) => (
                      <PortValueView key={i} value={v} runId={run.id} execKey={execKey} port={port} />
                    ))}
                  </section>
                ))
              : Object.entries(x.outputs).map(([port, v]) => (
                  <section key={port} className="flex flex-col gap-1.5" data-testid="wf-drawer-output" data-port={port}>
                    <h4 className="oxy-label">
                      {(def && outputDef(def, port)?.label) ?? port}{' '}
                      <span className="font-mono text-fg-muted">{v.type}</span>
                    </h4>
                    <PortValueView value={v} runId={run.id} execKey={execKey} port={port} />
                  </section>
                ))}
            {(tab === 'inputs' ? Object.keys(x.inputs) : Object.keys(x.outputs)).length === 0 && (
              <div className="text-small text-fg-muted">{tab === 'inputs' ? 'No inputs yet.' : 'No outputs yet.'}</div>
            )}
          </div>
        )}
        {tab === 'terminal' &&
          (terminalId && terminal ? (
            <TerminalView key={terminalId} terminalId={terminalId} />
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-center text-fg-muted">
              {x.status === 'pending' || x.status === 'ready'
                ? 'The agent has not started yet.'
                : 'The terminal is closed.'}
            </div>
          ))}
        {tab === 'events' && (
          <ol className="flex flex-col gap-1 text-small" data-testid="wf-drawer-events">
            {events.map((e) => (
              <li key={e.id} className="flex gap-2">
                <span className="flex-none font-mono text-fg-muted">{new Date(e.at).toLocaleTimeString()}</span>
                <span
                  className={cn(
                    e.level === 'error' ? 'text-danger' : e.level === 'warning' ? 'text-warning' : 'text-fg',
                  )}
                >
                  {e.text}
                </span>
              </li>
            ))}
            {events.length === 0 && <li className="text-fg-muted">No events yet.</li>}
          </ol>
        )}
      </div>
    </div>
  );
}
