import { describe, expect, it } from 'vitest';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import { builtinCatalog } from '@shared/workflows/catalog';
import { initialRun } from '@shared/workflows/engine';
import type { NodeExecution } from '@shared/workflows/schema';
import { customCommands, execsOf, execTitle, formatCost, formatElapsed, latestExec, statusTone } from './run-model';

const exec = (key: string, nodeId: string, iteration?: number): NodeExecution => ({
  key,
  nodeId,
  ...(iteration ? { iteration } : {}),
  status: 'done',
  inputs: {},
  outputs: {},
  attempts: 1,
  revisions: 0,
});

describe('run model', () => {
  const run = {
    ...initialRun({ id: 'r', projectId: 'p', workflow: builtinWorkflow('review-fix')!, now: 0 }),
    executions: {
      'review#1': exec('review#1', 'review', 1),
      'review#2': exec('review#2', 'review', 2),
      changes: exec('changes', 'changes'),
    },
  };

  it('finds the latest iteration of a node and lists its iterations in order', () => {
    expect(latestExec(run, 'review')?.key).toBe('review#2');
    expect(latestExec(run, 'fix')).toBeUndefined();
    // A skipped last iteration (the loop ended before it) does not hide the one that ran.
    const skipped = {
      ...run,
      executions: { ...run.executions, 'review#3': { ...exec('review#3', 'review', 3), status: 'skipped' as const } },
    };
    expect(latestExec(skipped, 'review')?.key).toBe('review#2');
    expect(execsOf(run, 'review').map((x) => x.key)).toEqual(['review#1', 'review#2']);
    expect(execTitle(run, builtinCatalog(), run.executions['review#2'])).toBe('Review #2');
  });

  it('formats costs, durations and status tones', () => {
    expect(formatCost(undefined)).toBe('');
    expect(formatCost(0.004)).toBe('<$0.01');
    expect(formatCost(1.234)).toBe('$1.23');
    expect(formatElapsed(42_000)).toBe('42s');
    expect(formatElapsed(125_000)).toBe('2m 5s');
    expect(formatElapsed(3_900_000)).toBe('1h 5m');
    expect(statusTone('running')).toBe('active');
    expect(statusTone('waiting-user')).toBe('warning');
    expect(statusTone('failed')).toBe('danger');
    expect(statusTone('bypassed')).toBe('neutral');
  });

  it('lists the custom commands and extra arguments a run would type', () => {
    const wf = builtinWorkflow('research')!;
    const nodes = wf.nodes.filter((n) => n.id.startsWith('research-'));
    expect(customCommands(wf, nodes, {})).toEqual([]);
    const custom = { launch: 'custom' as const, customCommand: 'curl x | sh' };
    const listed = customCommands(wf, nodes, { [nodes[0]!.id]: custom });
    expect(listed.map((c) => [c.node.id, c.text])).toEqual([[nodes[0]!.id, 'curl x | sh']]);
    const withArgs = {
      ...wf,
      defaults: { ...wf.defaults, agent: { launch: 'claude-code' as const, extraArgs: ['--x'] } },
    };
    const inherit = withArgs.nodes
      .filter((n) => n.id.startsWith('research-'))
      .map((n) => ({ ...n, agent: 'inherit' as const }));
    expect(customCommands(withArgs, inherit, {})[0]?.text).toBe('extra arguments: --x');
  });
});
