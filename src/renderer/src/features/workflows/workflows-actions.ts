import type { AddPanelPositionOptions, DockviewApi } from 'dockview-react';
import { withScratchpadText } from '@shared/domain/ui-state';
import { registerCommand } from '../../lib/commands';
import { ipc } from '../../lib/ipc-client';
import { useProjectsStore } from '../../stores/projects-store';
import { useUiStore } from '../../stores/ui-store';
import { notify } from '../../ui/Toast';
import { workspaceFor } from '../attention/reveal';
import { getActiveWorkspace, getWorkspaceApi } from '../layout/workspace-registry';
import { useWorkflowsStore } from './workflows-store';

export const WORKFLOWS_TOOL_ID = 'workflows';
export const WORKFLOWS_PANEL_TITLE = 'Workflows';
const panelId = (projectId: string) => `workflows-${projectId}`.slice(0, 80);

/** Opens (or activates) the Workflows panel of a workspace; one per workspace. */
export function openWorkflowsPanel(api: DockviewApi, projectId: string, position?: AddPanelPositionOptions): void {
  const existing = api.panels.find((p) => p.api.component === 'workflows');
  if (existing) {
    existing.api.setActive();
    return;
  }
  api.addPanel({
    id: panelId(projectId),
    component: 'workflows',
    title: WORKFLOWS_PANEL_TITLE,
    params: { projectId },
    ...(position ? { position } : {}),
  });
}

/** The Workflows panel of a project (command palette, notifications), optionally at a run. */
export async function showWorkflows(projectId?: string, runId?: string): Promise<void> {
  const id = projectId ?? useProjectsStore.getState().activeId;
  if (!id) {
    notify('info', 'Open a project first');
    return;
  }
  const api = projectId ? await workspaceFor(id) : (getActiveWorkspace()?.api ?? (await workspaceFor(id)));
  if (!api) return;
  openWorkflowsPanel(api, id);
  if (runId) useWorkflowsStore.getState().showRun(id, runId);
}

/** Whether the user looks at this run in a Workflows panel right now. */
export function isRunVisible(projectId: string, runId: string): boolean {
  if (document.visibilityState !== 'visible') return false;
  if (useProjectsStore.getState().activeId !== projectId) return false;
  const panel = getWorkspaceApi(projectId)?.panels.find((p) => p.api.component === 'workflows');
  if (!panel || panel.group.activePanel?.id !== panel.id) return false;
  return useWorkflowsStore.getState().openRun[projectId] === runId;
}

/** The canvas that has keyboard focus (its commands: bypass, mute, save, undo…). */
export interface CanvasCommands {
  toggleBypass: () => void;
  toggleMute: () => void;
  run: () => void;
  save: () => void;
  undo: () => void;
  redo: () => void;
  duplicate: () => void;
}

let focusedCanvas: CanvasCommands | null = null;
/** The focused canvas's commands; `null` with `previous` clears only if that canvas still has them. */
export function setFocusedCanvas(c: CanvasCommands | null, previous?: CanvasCommands): void {
  if (c === null && previous && focusedCanvas !== previous) return;
  focusedCanvas = c;
}

export function registerWorkflowsCommands(): void {
  registerCommand({ id: 'workflows.open', title: 'Workflows: Open', run: () => showWorkflows() });
  const canvas = (id: keyof CanvasCommands, title: string) =>
    registerCommand({
      id: `workflows.${id}`,
      title: `Workflows: ${title}`,
      internal: true,
      run: () => focusedCanvas?.[id](),
    });
  canvas('toggleBypass', 'Bypass Selected Nodes');
  canvas('toggleMute', 'Mute Selected Nodes');
  canvas('run', 'Run');
  canvas('save', 'Save');
  canvas('undo', 'Undo');
  canvas('redo', 'Redo');
  canvas('duplicate', 'Duplicate Selected Nodes');
  ipc.on('workflows:open', ({ projectId, runId }) => void showWorkflows(projectId, runId));
  ipc.on('workflows:notify', ({ title, body, level, projectId, runId }) => {
    if (isRunVisible(projectId, runId)) return;
    notify(level === 'info' ? 'success' : level, title, {
      description: body,
      id: `workflows-${runId}`,
      action: { label: 'Show', onClick: () => void showWorkflows(projectId, runId) },
    });
  });
  // "Copy to scratchpad": the renderer owns the scratchpad.
  ipc.on('workflows:scratchpad', ({ projectId, text }) => {
    const ui = useUiStore.getState();
    ui.setScratchpad(withScratchpadText(ui.state.scratchpad, projectId, text));
  });
}

export const errorText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '');
