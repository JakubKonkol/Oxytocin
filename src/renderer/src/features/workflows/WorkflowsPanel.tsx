import '../ensemble/ensemble.css';
import './workflows.css';
import type { IDockviewPanelProps } from 'dockview-react';
import { AlertTriangle, FileInput, Network, PanelLeft, Play, Plus } from 'lucide-react';
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { builtinCatalog, type Catalog } from '@shared/workflows/catalog';
import { NODE_CATEGORIES, type WorkflowRun } from '@shared/workflows/schema';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { notify } from '../../ui/Toast';
import { askText } from '../ensemble/ui';
import { addNode } from './editing';
import { WorkflowsBetaBadge, WorkflowsBetaNotice } from './parts';
import { formatCost, RUN_STATUS_LABELS } from './run-model';
import { RunDialog } from './RunDialog';
import { RunView } from './RunView';
import { NODE_DRAG_TYPE } from './WorkflowCanvas';
import { nextNodePosition, WorkflowEditor } from './WorkflowEditor';
import { errorText } from './workflows-actions';
import { currentWorkflow, isDirty, type LibraryEntry, projectRuns, useWorkflowsStore } from './workflows-store';

export interface WorkflowsPanelParams {
  projectId: string;
}

const CATALOG: Catalog = builtinCatalog();

const RUN_DOT: Record<WorkflowRun['status'], string> = {
  queued: 'bg-fg-muted',
  preparing: 'bg-accent',
  running: 'bg-accent',
  paused: 'bg-warning',
  done: 'bg-success',
  failed: 'bg-danger',
  stopped: 'bg-danger',
  interrupted: 'bg-warning',
};

function LibraryItem({
  entry,
  selected,
  dirty,
  lastRun,
  onOpen,
  onRun,
}: {
  entry: LibraryEntry;
  selected: boolean;
  dirty: boolean;
  lastRun: WorkflowRun | undefined;
  onOpen: () => void;
  onRun: () => void;
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      data-testid="wf-library-item"
      data-workflow-id={entry.workflow.id}
      className={cn(
        'group flex w-full cursor-default items-center gap-1.5 rounded-control px-2 py-1',
        selected ? 'bg-focus-tint' : 'hover:bg-card-hover',
      )}
      onClick={onOpen}
      title={entry.workflow.description}
    >
      {lastRun ? (
        <span
          className={cn('size-1.5 flex-none rounded-full', RUN_DOT[lastRun.status])}
          title={`Last run here: ${RUN_STATUS_LABELS[lastRun.status]}`}
        />
      ) : (
        <span className="size-1.5 flex-none" />
      )}
      <span className="min-w-0 flex-1 truncate text-ui text-fg">{entry.workflow.name}</span>
      {dirty && <span className="flex-none text-small text-warning">●</span>}
      <IconButton
        label={`Run ${entry.workflow.name}`}
        data-testid="wf-library-run"
        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        icon={<Play size={12} />}
        onClick={(e) => {
          e.stopPropagation();
          onRun();
        }}
      />
    </div>
  );
}

function Palette({ onAdd }: { onAdd: (type: string) => void }) {
  const [open, setOpen] = useState<string | null>('Agents');
  const types = [...CATALOG.values()];
  return (
    <div className="flex flex-col gap-0.5" data-testid="wf-palette">
      <h3 className="oxy-label px-2 pt-2 pb-1">Nodes</h3>
      {NODE_CATEGORIES.filter((c) => types.some((t) => t.category === c)).map((cat) => (
        <div key={cat}>
          <button
            type="button"
            className="flex w-full items-center px-2 py-0.5 text-left text-small font-semibold text-fg-secondary hover:text-fg"
            aria-expanded={open === cat}
            onClick={() => setOpen(open === cat ? null : cat)}
          >
            {open === cat ? '▾' : '▸'} {cat}
          </button>
          {open === cat &&
            types
              .filter((t) => t.category === cat)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  draggable
                  data-testid="wf-palette-item"
                  data-type={t.id}
                  title={`${t.description}\nDrag onto the canvas, or click to add.`}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(NODE_DRAG_TYPE, t.id);
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  onClick={() => onAdd(t.id)}
                  className="flex w-full items-center rounded-badge py-0.5 pr-2 pl-5 text-left text-ui text-fg hover:bg-card-hover"
                >
                  {t.title}
                </button>
              ))}
        </div>
      ))}
    </div>
  );
}

function RunHistory({ projectId }: { projectId: string }) {
  const runs = useWorkflowsStore((s) => s.runs);
  const openRun = useWorkflowsStore((s) => s.openRun[projectId] ?? null);
  const list = useMemo(() => projectRuns(runs, projectId), [runs, projectId]);
  return (
    <div className="flex flex-col" data-testid="wf-history">
      <h3 className="oxy-label px-2 pt-3 pb-1">Runs in this project</h3>
      {list.map((r) => (
        <button
          key={r.id}
          type="button"
          data-testid="wf-run-item"
          data-run-id={r.id}
          data-status={r.status}
          onClick={() => useWorkflowsStore.getState().showRun(projectId, r.id)}
          className={cn(
            'flex w-full flex-col gap-0.5 rounded-control px-2 py-1 text-left',
            openRun === r.id ? 'bg-focus-tint' : 'hover:bg-card-hover',
          )}
        >
          <span className="flex w-full items-center gap-1.5">
            <span className={cn('size-1.5 flex-none rounded-full', RUN_DOT[r.status])} />
            <span className="min-w-0 flex-1 truncate text-ui text-fg">{r.workflow.name}</span>
            {r.needs.length > 0 && <AlertTriangle size={11} className="flex-none text-warning" />}
          </span>
          <span className="truncate pl-3 text-small text-fg-muted">
            {RUN_STATUS_LABELS[r.status]} ·{' '}
            {new Date(r.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}
            {r.costUsd ? ` · ${formatCost(r.costUsd)}` : ''}
          </span>
        </button>
      ))}
      {list.length === 0 && <div className="px-2 text-small text-fg-muted">No runs yet.</div>}
    </div>
  );
}

/**
 * Whether an element is at least `min` wide (null until it has a size, e.g. while its panel is hidden). Measured
 * before the first paint, and re-rendered only when the answer changes (not on every pixel of a resize).
 */
function useWideEnough(ref: RefObject<HTMLElement | null>, min: number): boolean | null {
  const [wide, setWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (width: number) => setWide(width > 0 ? width >= min : null);
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver(([entry]) => update(entry?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, min]);
  return wide;
}

/** Below this panel width the sidebar starts collapsed (the canvas needs the room). */
const WIDE_PANEL = 760;

/** The Workflows panel (beta): library and node palette, the graph editor or a run, the run history. */
export function WorkflowsPanel({ params }: IDockviewPanelProps<WorkflowsPanelParams>) {
  const projectId = params.projectId;
  const library = useWorkflowsStore((s) => s.library);
  const problems = useWorkflowsStore((s) => s.problems);
  const loaded = useWorkflowsStore((s) => s.libraryLoaded);
  const drafts = useWorkflowsStore((s) => s.drafts);
  const runs = useWorkflowsStore((s) => s.runs);
  const openId = useWorkflowsStore((s) => s.openWorkflow[projectId]);
  const runId = useWorkflowsStore((s) => s.openRun[projectId] ?? null);
  const run = runId ? runs[runId] : undefined;
  const [runDialog, setRunDialog] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const wide = useWideEnough(rootRef, WIDE_PANEL);
  const [sidebarChoice, setSidebarChoice] = useState<boolean | null>(null);
  const sidebar = sidebarChoice ?? wide ?? true;

  const selected = openId && library.some((e) => e.workflow.id === openId) ? openId : null;
  useEffect(() => {
    if (loaded && openId === undefined && library[0])
      useWorkflowsStore.getState().open(projectId, library[0].workflow.id);
  }, [loaded, openId, library, projectId]);

  const lastRuns = useMemo(() => {
    const out = new Map<string, WorkflowRun>();
    for (const r of projectRuns(runs, projectId)) if (!out.has(r.workflow.id)) out.set(r.workflow.id, r);
    return out;
  }, [runs, projectId]);

  const open = (id: string) => useWorkflowsStore.getState().open(projectId, id);
  const runWorkflow = (id: string) => {
    open(id);
    setRunDialog(id);
  };
  const dialogWorkflow = runDialog ? currentWorkflow(useWorkflowsStore.getState(), runDialog) : undefined;
  const builtins = library.filter((e) => e.builtin);
  const mine = library.filter((e) => !e.builtin);

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 flex-col bg-surface"
      data-testid="wf-panel"
      data-project-id={projectId}
      data-measured={wide !== null}
    >
      <div className="flex flex-none items-center gap-2 border-b border-line-subtle px-2 py-1.5">
        <IconButton
          label={sidebar ? 'Hide the library' : 'Show the library'}
          data-testid="wf-sidebar-toggle"
          aria-pressed={sidebar}
          icon={<PanelLeft size={14} />}
          onClick={() => setSidebarChoice(!sidebar)}
        />
        <Network size={15} className="flex-none text-accent" />
        <span className="font-semibold text-fg">Workflows</span>
        <WorkflowsBetaBadge />
      </div>
      <WorkflowsBetaNotice />
      <div className="flex min-h-0 flex-1">
        {sidebar && (
          <div className="flex w-52 flex-none flex-col border-r border-line-subtle" data-testid="wf-library">
            <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2" role="listbox" aria-label="Workflows">
              <h3 className="oxy-label px-2 pt-2 pb-1">Built-in</h3>
              {builtins.map((e) => (
                <LibraryItem
                  key={e.workflow.id}
                  entry={e}
                  selected={selected === e.workflow.id && !run}
                  dirty={isDirty(drafts[e.workflow.id])}
                  lastRun={lastRuns.get(e.workflow.id)}
                  onOpen={() => open(e.workflow.id)}
                  onRun={() => runWorkflow(e.workflow.id)}
                />
              ))}
              <h3 className="oxy-label px-2 pt-3 pb-1">Mine</h3>
              {mine.map((e) => (
                <LibraryItem
                  key={e.workflow.id}
                  entry={e}
                  selected={selected === e.workflow.id && !run}
                  dirty={isDirty(drafts[e.workflow.id])}
                  lastRun={lastRuns.get(e.workflow.id)}
                  onOpen={() => open(e.workflow.id)}
                  onRun={() => runWorkflow(e.workflow.id)}
                />
              ))}
              {problems.map((p) => (
                <div
                  key={p.file}
                  className="flex items-start gap-1 px-2 py-1 text-small text-danger"
                  data-testid="wf-library-problem"
                  title={p.error}
                >
                  <AlertTriangle size={11} className="mt-0.5 flex-none" />
                  <span className="min-w-0 truncate">{p.file.split(/[\\/]/).pop()}</span>
                </div>
              ))}
              {mine.length === 0 && problems.length === 0 && (
                <div className="px-2 text-small text-fg-muted">Duplicate a built-in workflow or create one.</div>
              )}
              <div className="flex gap-1 px-1 pt-2">
                <IconButton
                  label="New workflow"
                  data-testid="wf-new"
                  icon={<Plus size={14} />}
                  onClick={() =>
                    void askText({ title: 'New workflow', placeholder: 'Name', confirmLabel: 'Create' }).then(
                      async (name) => {
                        if (!name) return;
                        try {
                          const wf = await ipc.invoke('workflows:create', { name });
                          useWorkflowsStore.getState().markSaved(wf);
                          open(wf.id);
                        } catch (e) {
                          notify('error', errorText(e));
                        }
                      },
                    )
                  }
                />
                <IconButton
                  label="Import a workflow file"
                  icon={<FileInput size={14} />}
                  onClick={() =>
                    void ipc.invoke('workflows:import', {}).then(
                      (wf) => {
                        if (!wf) return;
                        useWorkflowsStore.getState().markSaved(wf);
                        open(wf.id);
                      },
                      (e: unknown) =>
                        notify('error', 'The workflow could not be imported', { description: errorText(e) }),
                    )
                  }
                />
              </div>
              <RunHistory projectId={projectId} />
              {!run && selected && (
                <Palette
                  onAdd={(type) =>
                    useWorkflowsStore
                      .getState()
                      .edit(selected, (wf) => addNode(wf, CATALOG, type, nextNodePosition(wf)).wf)
                  }
                />
              )}
            </div>
          </div>
        )}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {run ? (
            <RunView key={run.id} run={run} catalog={CATALOG} />
          ) : selected ? (
            <WorkflowEditor
              key={selected}
              projectId={projectId}
              workflowId={selected}
              catalog={CATALOG}
              onRun={() => setRunDialog(selected)}
            />
          ) : (
            <EmptyState
              className="h-full"
              title={loaded ? 'Pick a workflow' : 'Loading…'}
              description="Workflows connect agents, approvals and git steps into a graph you run on this project."
            />
          )}
        </div>
      </div>
      {dialogWorkflow && (
        <RunDialog wf={dialogWorkflow} catalog={CATALOG} projectId={projectId} onClose={() => setRunDialog(null)} />
      )}
    </div>
  );
}
