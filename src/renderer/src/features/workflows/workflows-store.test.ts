import { describe, expect, it, vi } from 'vitest';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import { initialRun } from '@shared/workflows/engine';
import type { Workflow, WorkflowRun } from '@shared/workflows/schema';

let resolveRuns: (runs: WorkflowRun[]) => void = () => undefined;
const invoke = vi.fn((channel: string): Promise<unknown> =>
  channel === 'workflows:runs'
    ? new Promise<WorkflowRun[]>((r) => (resolveRuns = r))
    : Promise.resolve({ entries: [], problems: [] }),
);
vi.mock('../../lib/ipc-client', () => ({ ipc: { invoke, on: vi.fn() } }));

const { isDirty, useWorkflowsStore } = await import('./workflows-store');

const wf = { ...builtinWorkflow('spec-only')!, id: 'mine', name: 'Mine' } as Workflow;
const run = (id: string, seq: number): WorkflowRun => ({
  ...initialRun({ id, projectId: 'p', workflow: wf, now: 0 }),
  seq,
});

describe('workflows store', () => {
  it('keeps edits made while a save was in flight', () => {
    const s = useWorkflowsStore.getState();
    s.markSaved(wf);
    s.edit('mine', (w) => ({ ...w, name: 'Sent' }));
    const sent = useWorkflowsStore.getState().drafts['mine']!.current;
    // Typing goes on while the save runs.
    s.edit('mine', (w) => ({ ...w, name: 'Sent and more' }), true);
    s.markSaved({ ...sent }, undefined, sent);
    const d = useWorkflowsStore.getState().drafts['mine']!;
    expect(d.current.name).toBe('Sent and more');
    expect(d.saved.name).toBe('Sent');
    expect(isDirty(d)).toBe(true);
  });

  it('a non-typing edit is an undo step of its own', () => {
    const s = useWorkflowsStore.getState();
    s.markSaved({ ...wf, name: 'A' });
    s.edit('mine', (w) => ({ ...w, description: 'moved' }));
    s.edit('mine', (w) => ({ ...w, name: 'AB' }), true);
    s.undo('mine');
    expect(useWorkflowsStore.getState().drafts['mine']!.current.description).toBe('moved');
  });

  it('a run list loaded before newer events does not undo them', async () => {
    const s = useWorkflowsStore.getState();
    const loading = s.loadRuns();
    s.upsertRun(run('a', 5));
    s.upsertRun(run('b', 1));
    s.removeRun('b');
    resolveRuns([run('a', 2), run('b', 1), run('c', 1)]);
    await loading;
    const runs = useWorkflowsStore.getState().runs;
    expect(runs['a']!.seq).toBe(5);
    expect(runs['b']).toBeUndefined();
    expect(runs['c']).toBeDefined();
  });
});
