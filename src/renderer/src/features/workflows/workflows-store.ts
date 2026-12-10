import { create } from 'zustand';
import { isActiveRunStatus, type Workflow, type WorkflowRun } from '@shared/workflows/schema';
import { ipc } from '../../lib/ipc-client';

export interface LibraryEntry {
  workflow: Workflow;
  builtin: boolean;
}

/** An open workflow in the editor: the saved version, the edited one and its history. */
export interface WorkflowDraft {
  saved: Workflow;
  current: Workflow;
  past: Workflow[];
  future: Workflow[];
}

const MAX_HISTORY = 100;

interface WorkflowsStore {
  library: LibraryEntry[];
  problems: { file: string; error: string }[];
  libraryLoaded: boolean;
  runs: Record<string, WorkflowRun>;
  runsLoaded: boolean;
  /** The workflow open in the editor, per project. */
  openWorkflow: Record<string, string | null>;
  /** The run shown in run mode, per project (null: the editor). */
  openRun: Record<string, string | null>;
  /** The execution shown in the drawer, per run. */
  drawer: Record<string, string | null>;
  drafts: Record<string, WorkflowDraft>;
  loadLibrary: () => Promise<void>;
  loadRuns: () => Promise<void>;
  upsertRun: (run: WorkflowRun) => void;
  removeRun: (runId: string) => void;
  open: (projectId: string, workflowId: string | null) => void;
  showRun: (projectId: string, runId: string | null) => void;
  setDrawer: (runId: string, key: string | null) => void;
  /** Applies an edit; `coalesce` merges it with the previous one into one undo step (a drag, typing). */
  edit: (workflowId: string, update: (wf: Workflow) => Workflow, coalesce?: boolean) => void;
  undo: (workflowId: string) => void;
  redo: (workflowId: string) => void;
  /**
   * After a save: `workflow` is what the library stored. `sent` is the version that was saved; edits made while
   * the save was in flight stay (the draft is then still dirty).
   */
  markSaved: (workflow: Workflow, previousId?: string, sent?: Workflow) => void;
  discard: (workflowId: string) => void;
}

let lastEdit: { id: string; at: number } | null = null;
/** Runs deleted in this window (a list loaded before the deletion must not bring them back). */
const removedRuns = new Set<string>();
let libraryLoads = 0;

export const useWorkflowsStore = create<WorkflowsStore>((set, get) => ({
  library: [],
  problems: [],
  libraryLoaded: false,
  runs: {},
  runsLoaded: false,
  openWorkflow: {},
  openRun: {},
  drawer: {},
  drafts: {},
  async loadLibrary() {
    const load = ++libraryLoads;
    const { entries, problems } = await ipc.invoke('workflows:library', {});
    // Only the latest load counts (a slower earlier one would show an older library).
    if (load !== libraryLoads) return;
    set({ library: entries, problems, libraryLoaded: true });
  },
  async loadRuns() {
    const list = await ipc.invoke('workflows:runs', {});
    // Events that arrived while the list loaded are newer than it: they win.
    const current = get().runs;
    const runs: Record<string, WorkflowRun> = {};
    for (const r of list) {
      if (removedRuns.has(r.id)) continue;
      const c = current[r.id];
      runs[r.id] = c && c.seq >= r.seq ? c : r;
    }
    for (const [id, c] of Object.entries(current)) runs[id] ??= c;
    set({ runs, runsLoaded: true });
  },
  upsertRun(run) {
    set({ runs: { ...get().runs, [run.id]: run } });
  },
  removeRun(runId) {
    removedRuns.add(runId);
    const { [runId]: _gone, ...runs } = get().runs;
    const openRun = Object.fromEntries(Object.entries(get().openRun).map(([p, r]) => [p, r === runId ? null : r]));
    set({ runs, openRun });
  },
  open(projectId, workflowId) {
    set({
      openWorkflow: { ...get().openWorkflow, [projectId]: workflowId },
      openRun: { ...get().openRun, [projectId]: null },
    });
  },
  showRun(projectId, runId) {
    set({ openRun: { ...get().openRun, [projectId]: runId } });
  },
  setDrawer(runId, key) {
    set({ drawer: { ...get().drawer, [runId]: key } });
  },
  edit(workflowId, update, coalesce = false) {
    const drafts = get().drafts;
    const entry = get().library.find((e) => e.workflow.id === workflowId);
    const draft =
      drafts[workflowId] ?? (entry ? { saved: entry.workflow, current: entry.workflow, past: [], future: [] } : null);
    if (!draft) return;
    const next = update(draft.current);
    if (next === draft.current) return;
    const now = Date.now();
    const merge = coalesce && lastEdit?.id === workflowId && now - lastEdit.at < 800 && draft.past.length > 0;
    // Only typing continues a step: a drag or an added node is a step of its own, even right before typing.
    lastEdit = coalesce ? { id: workflowId, at: now } : null;
    set({
      drafts: {
        ...drafts,
        [workflowId]: {
          ...draft,
          current: next,
          past: merge ? draft.past : [...draft.past, draft.current].slice(-MAX_HISTORY),
          future: [],
        },
      },
    });
  },
  undo(workflowId) {
    const d = get().drafts[workflowId];
    if (!d?.past.length) return;
    lastEdit = null;
    set({
      drafts: {
        ...get().drafts,
        [workflowId]: { ...d, current: d.past.at(-1)!, past: d.past.slice(0, -1), future: [d.current, ...d.future] },
      },
    });
  },
  redo(workflowId) {
    const d = get().drafts[workflowId];
    if (!d?.future.length) return;
    lastEdit = null;
    set({
      drafts: {
        ...get().drafts,
        [workflowId]: { ...d, current: d.future[0]!, past: [...d.past, d.current], future: d.future.slice(1) },
      },
    });
  },
  markSaved(workflow, previousId, sent) {
    const drafts = { ...get().drafts };
    if (previousId && previousId !== workflow.id) delete drafts[previousId];
    const d = drafts[workflow.id];
    const editedMeanwhile = !!d && !!sent && d.current !== sent;
    drafts[workflow.id] = d
      ? { ...d, saved: workflow, current: editedMeanwhile ? d.current : workflow }
      : { saved: workflow, current: workflow, past: [], future: [] };
    lastEdit = null;
    const library = get().library.some((e) => e.workflow.id === workflow.id)
      ? get().library.map((e) => (e.workflow.id === workflow.id ? { ...e, workflow } : e))
      : [...get().library, { workflow, builtin: false }];
    set({ drafts, library });
  },
  discard(workflowId) {
    lastEdit = null;
    const { [workflowId]: _gone, ...drafts } = get().drafts;
    set({ drafts });
  },
}));

/** The workflow as the editor shows it (the draft, else the library's). */
export function currentWorkflow(s: Pick<WorkflowsStore, 'drafts' | 'library'>, id: string | null | undefined) {
  if (!id) return undefined;
  return s.drafts[id]?.current ?? s.library.find((e) => e.workflow.id === id)?.workflow;
}

export const isDirty = (d: WorkflowDraft | undefined): boolean => !!d && d.current !== d.saved;

export const projectRuns = (runs: Record<string, WorkflowRun>, projectId: string): WorkflowRun[] =>
  Object.values(runs)
    .filter((r) => r.projectId === projectId)
    .sort((a, b) => b.createdAt - a.createdAt);

export const activeRunOf = (runs: Record<string, WorkflowRun>, projectId: string): WorkflowRun | undefined =>
  projectRuns(runs, projectId).find((r) => isActiveRunStatus(r.status));

let subscribed = false;
export function subscribeWorkflows(): void {
  if (subscribed) return;
  subscribed = true;
  ipc.on('workflows:runChanged', (run) => useWorkflowsStore.getState().upsertRun(run));
  ipc.on('workflows:runRemoved', ({ runId }) => useWorkflowsStore.getState().removeRun(runId));
  ipc.on(
    'workflows:libraryChanged',
    () =>
      void useWorkflowsStore
        .getState()
        .loadLibrary()
        .catch(() => undefined),
  );
  void useWorkflowsStore
    .getState()
    .loadLibrary()
    .catch(() => undefined);
  void useWorkflowsStore
    .getState()
    .loadRuns()
    .catch(() => undefined);
}
