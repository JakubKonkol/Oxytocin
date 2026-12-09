import { AlertTriangle, CheckCircle2, Copy, Download, Play, Redo2, Save, Settings2, Trash2, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Catalog } from '@shared/workflows/catalog';
import type { Workflow } from '@shared/workflows/schema';
import { hasErrors, type Problem, validate } from '@shared/workflows/validate';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { confirmDialog } from '../../stores/dialog-store';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { Kbd } from '../../ui/Kbd';
import { notify } from '../../ui/Toast';
import { addNode, duplicateNodes, toggleMode } from './editing';
import { SettingsDialog } from './SettingsDialog';
import { WorkflowCanvas } from './WorkflowCanvas';
import { type CanvasCommands, errorText, setFocusedCanvas } from './workflows-actions';
import { currentWorkflow, isDirty, useWorkflowsStore } from './workflows-store';

/** Saves the editor's workflow; a built-in one is saved as a user copy (FR-LIB-2). Returns the saved workflow. */
export async function saveWorkflow(projectId: string, id: string): Promise<Workflow | null> {
  const store = useWorkflowsStore.getState();
  const wf = currentWorkflow(store, id);
  const entry = store.library.find((e) => e.workflow.id === id);
  if (!wf) return null;
  try {
    if (entry?.builtin) {
      const copy = await ipc.invoke('workflows:duplicate', { id });
      const { builtin: _builtin, ...rest } = wf;
      const saved = await ipc.invoke('workflows:save', {
        workflow: { ...rest, id: copy.id, name: wf.name === entry.workflow.name ? copy.name : wf.name },
      });
      store.markSaved(saved, id);
      store.open(projectId, saved.id);
      notify('success', `Saved as "${saved.name}"`, { description: 'Built-in workflows are read-only.' });
      return saved;
    }
    const saved = await ipc.invoke('workflows:save', { workflow: wf });
    store.markSaved(saved);
    return saved;
  } catch (e) {
    notify('error', 'The workflow could not be saved', { description: errorText(e) });
    return null;
  }
}

/** Fuzzy-ish match over title, category, description and port types (`REVIEW` lists nodes with REVIEW ports). */
function searchNodes(catalog: Catalog, q: string) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return [...catalog.values()].filter((d) => {
    const hay = [d.title, d.category, d.description, ...d.inputs.map((p) => p.type), ...d.outputs.map((p) => p.type)]
      .join(' ')
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

function NodeSearch({
  catalog,
  onPick,
  onClose,
}: {
  catalog: Catalog;
  onPick: (type: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [index, setIndex] = useState(0);
  const results = useMemo(() => searchNodes(catalog, q).slice(0, 12), [catalog, q]);
  return (
    <div
      className="absolute top-3 left-1/2 z-20 flex w-80 -translate-x-1/2 flex-col rounded-control border border-line bg-elevated p-1 shadow-elevated"
      data-testid="wf-node-search"
    >
      <input
        autoFocus
        value={q}
        placeholder="Add a node…"
        data-testid="wf-node-search-input"
        className="h-7 rounded-badge border border-line bg-input px-2 text-ui text-fg"
        onChange={(e) => {
          setQ(e.target.value);
          setIndex(0);
        }}
        onBlur={onClose}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
          else if (e.key === 'ArrowDown') setIndex((i) => Math.min(i + 1, results.length - 1));
          else if (e.key === 'ArrowUp') setIndex((i) => Math.max(i - 1, 0));
          else if (e.key === 'Enter' && results[index]) onPick(results[index].id);
          else return;
          e.preventDefault();
        }}
      />
      <div className="mt-1 max-h-72 overflow-auto">
        {results.map((d, i) => (
          <button
            key={d.id}
            type="button"
            data-testid="wf-node-search-result"
            data-type={d.id}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(d.id);
            }}
            className={cn(
              'flex w-full flex-col rounded-badge px-2 py-1 text-left',
              i === index ? 'bg-focus-tint' : 'hover:bg-card-hover',
            )}
          >
            <span className="text-ui text-fg">
              {d.title} <span className="text-small text-fg-muted">· {d.category}</span>
            </span>
            <span className="truncate text-small text-fg-muted">{d.description}</span>
          </button>
        ))}
        {results.length === 0 && <div className="px-2 py-1 text-small text-fg-muted">No node matches.</div>}
      </div>
    </div>
  );
}

/** Where a node added from the palette goes: right of the graph, at the top. */
export function nextNodePosition(wf: Workflow): [number, number] {
  if (!wf.nodes.length) return [0, 0];
  const maxX = Math.max(...wf.nodes.map((n) => n.pos[0]));
  const minY = Math.min(...wf.nodes.map((n) => n.pos[1]));
  return [maxX + 320, minY];
}

/** The graph editor of one workflow: header, canvas, validation footer (ui.md §2). */
export function WorkflowEditor({
  projectId,
  workflowId,
  catalog,
  onRun,
}: {
  projectId: string;
  workflowId: string;
  catalog: Catalog;
  onRun: () => void;
}) {
  const wf = useWorkflowsStore((s) => currentWorkflow(s, workflowId));
  const draft = useWorkflowsStore((s) => s.drafts[workflowId]);
  const builtin = useWorkflowsStore((s) => s.library.find((e) => e.workflow.id === workflowId)?.builtin ?? false);
  const dirty = isDirty(draft);
  // Continuous validation: the structure locally at once, the environment (git, MCP, CLIs) from main, debounced.
  const local = useMemo(() => (wf ? validate(wf, catalog) : []), [wf, catalog]);
  const [checked, setChecked] = useState<{ wf: Workflow; problems: Problem[] } | null>(null);
  const problems = checked && checked.wf === wf ? checked.problems : local;
  const [search, setSearch] = useState<[number, number] | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const selection = useRef<string[]>([]);

  const edit = useCallback(
    (update: (w: Workflow) => Workflow, coalesce?: boolean) =>
      useWorkflowsStore.getState().edit(workflowId, update, coalesce),
    [workflowId],
  );

  useEffect(() => {
    if (!wf) return;
    let alive = true;
    const t = setTimeout(() => {
      ipc.invoke('workflows:check', { projectId, workflow: wf }).then(
        (p) => alive && setChecked({ wf, problems: p }),
        () => undefined,
      );
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [wf, catalog, projectId]);

  const commands = useMemo<CanvasCommands>(
    () => ({
      toggleBypass: () => selection.current.length && edit((w) => toggleMode(w, selection.current, 'bypassed')),
      toggleMute: () => selection.current.length && edit((w) => toggleMode(w, selection.current, 'muted')),
      run: onRun,
      save: () => void saveWorkflow(projectId, workflowId),
      undo: () => useWorkflowsStore.getState().undo(workflowId),
      redo: () => useWorkflowsStore.getState().redo(workflowId),
      duplicate: () => selection.current.length && edit((w) => duplicateNodes(w, selection.current).wf),
    }),
    [edit, onRun, projectId, workflowId],
  );
  useEffect(() => () => setFocusedCanvas(null), []);

  if (!wf) return null;
  const errors = problems.filter((p) => p.severity === 'error');
  const warnings = problems.filter((p) => p.severity === 'warning');

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="wf-editor" data-workflow-id={wf.id}>
      <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-subtle px-3 py-1.5 [&_button]:flex-none [&_button]:whitespace-nowrap">
        <span className="min-w-16 truncate font-semibold text-fg" data-testid="wf-editor-name" title={wf.description}>
          {wf.name}
        </span>
        {dirty && (
          <span className="flex-none text-small text-warning" data-testid="wf-dirty" title="Unsaved changes">
            ● unsaved
          </span>
        )}
        {builtin && (
          <Badge variant="neutral" title="Built-in workflows are read-only: saving creates your copy">
            Built-in
          </Badge>
        )}
        <span className="min-w-0 flex-1" />
        <IconButton
          label="Undo (Ctrl+Z)"
          icon={<Undo2 size={14} />}
          disabled={!draft?.past.length}
          onClick={commands.undo}
        />
        <IconButton
          label="Redo (Ctrl+Y)"
          icon={<Redo2 size={14} />}
          disabled={!draft?.future.length}
          onClick={commands.redo}
        />
        {dirty && (
          <Button
            size="sm"
            variant="ghost"
            data-testid="wf-revert"
            onClick={() => useWorkflowsStore.getState().discard(workflowId)}
          >
            Revert
          </Button>
        )}
        <Button
          size="sm"
          variant={dirty ? 'primary' : 'secondary'}
          data-testid="wf-save"
          disabled={!dirty}
          onClick={commands.save}
          title="Save (Ctrl+S)"
        >
          <Save size={12} /> {builtin ? 'Save as copy' : 'Save'}
        </Button>
        <IconButton
          label="Duplicate the workflow"
          data-testid="wf-duplicate"
          icon={<Copy size={14} />}
          onClick={() =>
            void ipc.invoke('workflows:duplicate', { id: workflowId }).then(
              (copy) => {
                useWorkflowsStore.getState().markSaved(copy);
                useWorkflowsStore.getState().open(projectId, copy.id);
              },
              (e: unknown) => notify('error', errorText(e)),
            )
          }
        />
        <IconButton
          label="Export to a file"
          icon={<Download size={14} />}
          onClick={() =>
            void ipc.invoke('workflows:export', { id: workflowId }).catch((e: unknown) => notify('error', errorText(e)))
          }
        />
        {!builtin && (
          <IconButton
            label="Delete the workflow"
            data-testid="wf-delete"
            icon={<Trash2 size={14} />}
            onClick={() =>
              void confirmDialog({
                title: `Delete "${wf.name}"?`,
                description: 'The workflow file is removed from your library. Past runs stay in the history.',
                confirmLabel: 'Delete',
                destructive: true,
              }).then(async (ok) => {
                if (!ok) return;
                try {
                  await ipc.invoke('workflows:delete', { id: workflowId });
                  const store = useWorkflowsStore.getState();
                  store.discard(workflowId);
                  store.open(projectId, null);
                } catch (e) {
                  notify('error', errorText(e));
                }
              })
            }
          />
        )}
        <IconButton
          label="Workflow settings"
          data-testid="wf-settings-open"
          icon={<Settings2 size={14} />}
          onClick={() => setSettingsOpen(true)}
        />
        <Button
          size="sm"
          variant="primary"
          data-testid="wf-run"
          disabled={hasErrors(problems)}
          title={hasErrors(problems) ? 'Fix the errors first' : 'Run (Ctrl+Enter)'}
          onClick={onRun}
        >
          <Play size={12} /> Run
        </Button>
      </div>
      <div
        className="relative min-h-0 flex-1 outline-none"
        data-keycontext="workflow"
        tabIndex={0}
        onFocus={() => setFocusedCanvas(commands)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocusedCanvas(null);
        }}
      >
        <WorkflowCanvas
          testId="wf-canvas"
          wf={wf}
          catalog={catalog}
          problems={problems}
          readOnly={false}
          onEdit={edit}
          onConnectError={(reason) => notify('warning', reason, { id: 'wf-connect' })}
          onSelectionChange={(ids) => {
            selection.current = ids;
          }}
          onPaneDoubleClick={(pos) => setSearch(pos)}
          onDropType={(type, pos) => edit((w) => addNode(w, catalog, type, pos).wf)}
        />
        {search && (
          <NodeSearch
            catalog={catalog}
            onClose={() => setSearch(null)}
            onPick={(type) => {
              const pos = search;
              setSearch(null);
              edit((w) => addNode(w, catalog, type, pos).wf);
            }}
          />
        )}
      </div>
      <div
        className="flex flex-none items-center gap-2 border-t border-line-subtle px-3 py-1 text-small"
        data-testid="wf-validation"
        data-errors={errors.length}
        data-warnings={warnings.length}
      >
        {problems.length === 0 ? (
          <span className="flex items-center gap-1 text-fg-muted">
            <CheckCircle2 size={12} className="text-success" /> Ready to run
          </span>
        ) : (
          <span
            className={cn('flex min-w-0 items-center gap-1', errors.length ? 'text-danger' : 'text-warning')}
            title={problems.map((p) => `${p.severity}: ${p.message}`).join('\n')}
          >
            <AlertTriangle size={12} className="flex-none" />
            <span className="flex-none">
              {errors.length} error{errors.length === 1 ? '' : 's'} · {warnings.length} warning
              {warnings.length === 1 ? '' : 's'}:
            </span>
            <span className="truncate" data-testid="wf-validation-first">
              {(errors[0] ?? warnings[0])!.message}
            </span>
          </span>
        )}
        <span className="min-w-0 flex-1" />
        <span className="flex-none text-fg-muted">
          Double-click to add a node · <Kbd shortcut="Ctrl+B" /> bypass · <Kbd shortcut="Ctrl+M" /> mute
        </span>
      </div>
      {settingsOpen && (
        <SettingsDialog
          wf={wf}
          readOnly={builtin}
          onClose={() => setSettingsOpen(false)}
          onApply={(next) => edit(() => next)}
        />
      )}
    </div>
  );
}
