import { describe, expect, it } from 'vitest';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import { initialRun } from '@shared/workflows/engine';
import type { WorkflowRun } from '@shared/workflows/schema';
import { firstWorkflowNeed, workflowNeedsCount } from './WorkflowsStatusItem';

const run = (id: string, status: WorkflowRun['status'], needs: number, createdAt: number): WorkflowRun => ({
  ...initialRun({ id, projectId: `p-${id}`, workflow: builtinWorkflow('feature')!, now: createdAt }),
  status,
  needs: Array.from({ length: needs }, (_, i) => ({ id: `n${i}`, kind: 'approval' as const, text: 'x', at: 0 })),
});

describe('workflow needs', () => {
  it('counts needs of active runs only and finds the oldest run that waits', () => {
    const runs = {
      a: run('a', 'done', 2, 1),
      b: run('b', 'running', 1, 3),
      c: run('c', 'paused', 2, 2),
    };
    expect(workflowNeedsCount(runs)).toBe(3);
    expect(firstWorkflowNeed(runs)).toEqual({ projectId: 'p-c', runId: 'c' });
    expect(firstWorkflowNeed({ a: runs.a })).toBeNull();
  });
});
