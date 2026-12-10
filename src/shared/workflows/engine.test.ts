import { describe, expect, it } from 'vitest';
import { builtinWorkflow } from './builtin-workflows';
import { builtinCatalog } from './catalog';
import { type EngineEffect, type EngineEvent, freezeWorkflow, initialRun, reduce, REMINDER_IDLE_MS } from './engine';
import type { PortValue, Workflow, WorkflowRun } from './schema';

const catalog = builtinCatalog();

class Driver {
  run: WorkflowRun;
  now = 1_000;
  effects: EngineEffect[] = [];
  constructor(wf: Workflow, inputs: Record<string, string> = {}) {
    this.run = initialRun({ id: 'run-1', projectId: 'p1', workflow: wf, inputs, now: this.now });
  }
  send(e: EngineEvent): this {
    this.now += 10;
    const r = reduce(this.run, e, this.now, catalog);
    if (r.error) throw new Error(r.error);
    this.run = r.run;
    this.effects.push(...r.effects);
    return this;
  }
  start(): this {
    return this.send({ type: 'start' }).send({
      type: 'workspace-ready',
      workspace: { mode: 'current-checkout', path: '/p', isRepo: true, baseline: { tree: 'T0', dirtyFiles: [] } },
    });
  }
  /** Keys of start-agent effects not yet taken. */
  takeStarts(): string[] {
    const keys = this.effects.filter((e) => e.type === 'start-agent').map((e) => (e as { key: string }).key);
    this.effects = this.effects.filter((e) => e.type !== 'start-agent');
    return keys;
  }
  /** Starts an agent, makes it idle (assignment delivered) and submits. */
  agent(key: string, outputs: Record<string, PortValue>, summary = 'done'): this {
    this.send({ type: 'node-started', key, terminalId: `t-${key}`, cliSessionId: `s-${key}` });
    this.send({ type: 'agent-state', key, state: 'idle' });
    expect(this.effects.some((e) => e.type === 'deliver' && e.key === key)).toBe(true);
    this.send({ type: 'delivered', key });
    this.send({ type: 'agent-state', key, state: 'working' });
    return this.send({ type: 'submit', key, outputs, summary });
  }
  status(key: string) {
    return this.run.executions[key]?.status;
  }
}

const doc = (type: PortValue['type'], content: string, meta?: Record<string, unknown>): PortValue => ({
  type,
  content,
  producedAt: 0,
  ...(meta ? { meta } : {}),
});
const changes = (tree: string, files: string[]): PortValue => ({
  type: 'CHANGESET',
  changeset: { baseTree: 'T0', tree, files: files.map((path) => ({ path, status: 'M' })), stat: { add: 1, del: 0 } },
  producedAt: 0,
});
const review = (verdict: 'approve' | 'changes') =>
  doc('REVIEW', `## Verdict\n${verdict}\n\n## Findings\n`, {
    verdict,
    findings: verdict === 'changes' ? [{ severity: 'major', message: 'x' }] : [],
  });

describe('workflow engine', () => {
  it('runs Research: three agents in parallel, Synthesize gets the three reports, the result is shown', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: 'How does X work?' }).start();
    expect(d.status('question')).toBe('done');
    const starts = d.takeStarts();
    expect(starts.sort()).toEqual(['research-alternatives', 'research-code', 'research-docs']);
    expect(d.run.executions['research-code']!.inputs['question']![0]!.text).toContain('How does X work?');
    for (const k of starts) d.agent(k, { report: doc('RESEARCH', `## Answer\n${k}\n\n## Findings\n- a`) });
    expect(d.takeStarts()).toEqual(['synthesize']);
    const reports = d.run.executions['synthesize']!.inputs['reports']!;
    expect(reports).toHaveLength(3);
    d.agent('synthesize', { document: doc('RESEARCH', '# Report\n\nmerged') });
    expect(d.status('save')).toBe('bypassed');
    expect(d.status('show')).toBe('done');
    expect(d.run.status).toBe('done');
    expect(d.run.results).toHaveLength(1);
    expect(d.run.results[0]!.value.content).toContain('merged');
    expect(d.run.history.documents.map((x) => x.nodeId)).toEqual(['synthesize']);
    expect(d.effects.some((e) => e.type === 'finish' && e.outcome === 'success')).toBe(true);
  });

  it('respects the agents-at-the-same-time limit', () => {
    const wf = builtinWorkflow('research')!;
    const d = new Driver({ ...wf, settings: { ...wf.settings, maxConcurrentAgents: 2 } }, { question: 'q' }).start();
    const first = d.takeStarts();
    expect(first).toHaveLength(2);
    d.agent(first[0]!, { report: doc('RESEARCH', 'r') });
    expect(d.takeStarts()).toHaveLength(1);
  });

  it('runs Feature: approval, implement, review approves at once, fix skipped, summary gets implement changes', () => {
    const d = new Driver(builtinWorkflow('feature')!, { input: 'Add CSV export' }).start();
    expect(d.takeStarts()).toEqual(['specs']);
    d.agent('specs', { spec: doc('SPEC', '## Goal\n\n## Requirements\n- R1\n\n## Acceptance criteria') });
    expect(d.status('approve-spec')).toBe('waiting-user');
    expect(d.run.needs.map((n) => n.kind)).toContain('approval');
    // Specs stays alive: the approval may ask it to revise.
    expect(d.effects.some((e) => e.type === 'stop-agent' && e.key === 'specs')).toBe(false);
    d.send({
      type: 'approval',
      key: 'approve-spec',
      decision: 'approve',
      content: '## Goal\nedited\n\n## Requirements\n- R1',
    });
    expect(d.run.executions['approve-spec']!.outputs['approved']!.content).toContain('edited');
    expect(d.takeStarts()).toEqual(['implement']);
    expect(d.run.executions['implement']!.inputs['spec']![0]!.content).toContain('edited');
    d.agent('implement', { changes: changes('T1', ['a.ts']), notes: doc('DOCUMENT', 'notes') });
    expect(d.takeStarts()).toEqual(['review#1']);
    d.agent('review#1', { review: review('approve'), changes: changes('T1', ['a.ts']) });
    expect(d.run.loops['review-loop']).toMatchObject({ done: true, exitReason: 'until' });
    expect(d.status('fix#1')).toBe('skipped');
    expect(d.status('commit')).toBe('bypassed');
    expect(d.takeStarts()).toEqual(['summary']);
    const sx = d.run.executions['summary']!;
    expect(sx.inputs['changes']![0]!.changeset!.tree).toBe('T1');
    expect(sx.inputs['reviews']).toHaveLength(1);
    expect(sx.inputs['notes']).toHaveLength(1);
    expect(sx.inputs['commit']).toBeUndefined();
    d.agent('summary', { summary: doc('SUMMARY', '## What changed\n- a') });
    expect(d.run.status).toBe('done');
    expect(d.run.results[0]!.title).toBe('Summary');
  });

  it('loops review ⇄ fix, runs a final check and asks at the limit', () => {
    const d = new Driver(builtinWorkflow('review-fix')!, { intent: 'Should do X' }).start();
    // Git changes is a service builtin.
    expect(d.effects.some((e) => e.type === 'run-builtin' && e.key === 'changes')).toBe(true);
    d.send({ type: 'builtin-done', key: 'changes', outputs: { changes: changes('T1', ['a.ts']) } });
    expect(d.takeStarts()).toEqual(['review#1']);
    d.agent('review#1', { review: review('changes'), changes: changes('T1', ['a.ts']) });
    expect(d.takeStarts()).toEqual(['fix#1']);
    expect(d.run.executions['fix#1']!.inputs['review']![0]!.meta!['verdict']).toBe('changes');
    d.agent('fix#1', { changes: changes('T2', ['a.ts']), notes: doc('DOCUMENT', 'fixed') });
    expect(d.takeStarts()).toEqual(['review#2']);
    // The carried links: fix#1's changes and review#1 as the previous review.
    expect(d.run.executions['review#2']!.inputs['changes']![0]!.changeset!.tree).toBe('T2');
    expect(d.run.executions['review#2']!.inputs['previous']![0]!.from).toBe('review#1');
    d.agent('review#2', { review: review('changes'), changes: changes('T2', ['a.ts']) });
    d.agent(d.takeStarts()[0]!, { changes: changes('T3', ['a.ts']), notes: doc('DOCUMENT', 'fixed 2') });
    // Final check: only Review runs in iteration 3.
    expect(d.takeStarts()).toEqual(['review#3']);
    d.agent('review#3', { review: review('changes'), changes: changes('T3', ['a.ts']) });
    expect(d.run.executions['fix#3']).toBeUndefined();
    expect(d.run.needs.map((n) => n.kind)).toContain('loop-limit');
    expect(d.run.status).toBe('running');
    // One more round: the fix of iteration 3, then a final check again.
    d.send({ type: 'loop-decision', groupId: 'review-loop', decision: 'one-more' });
    expect(d.takeStarts()).toEqual(['fix#3']);
    d.agent('fix#3', { changes: changes('T4', ['a.ts']), notes: doc('DOCUMENT', 'fixed 3') });
    expect(d.takeStarts()).toEqual(['review#4']);
    d.agent('review#4', { review: review('approve'), changes: changes('T4', ['a.ts']) });
    expect(d.run.loops['review-loop']).toMatchObject({ done: true, exitReason: 'until', iteration: 4 });
    expect(d.takeStarts()).toEqual(['summary']);
    const sx = d.run.executions['summary']!;
    expect(sx.inputs['changes']![0]!.changeset!.tree).toBe('T4');
    expect(sx.inputs['reviews']).toHaveLength(4);
    expect(sx.inputs['notes']).toHaveLength(3);
  });

  it('continues with the latest values when the user chooses so at the limit', () => {
    const wf = builtinWorkflow('review-fix')!;
    wf.groups[0]!.loop!.maxIterations = 1;
    wf.groups[0]!.loop!.finalCheck = false;
    const d = new Driver(wf, { intent: 'X' }).start();
    d.send({ type: 'builtin-done', key: 'changes', outputs: { changes: changes('T1', ['a.ts']) } });
    d.agent('review#1', { review: review('changes'), changes: changes('T1', ['a.ts']) });
    d.agent('fix#1', { changes: changes('T2', ['a.ts']), notes: doc('DOCUMENT', 'n') });
    d.takeStarts();
    expect(d.run.needs.some((n) => n.kind === 'loop-limit')).toBe(true);
    d.send({ type: 'loop-decision', groupId: 'review-loop', decision: 'continue' });
    expect(d.takeStarts()).toEqual(['summary']);
    expect(d.run.executions['summary']!.inputs['changes']![0]!.changeset!.tree).toBe('T2');
  });

  it('request changes at an approval revises the producer in its own session and asks again', () => {
    const d = new Driver(builtinWorkflow('spec-only')!, { input: 'more' }).start();
    d.send({
      type: 'builtin-done',
      key: 'scratchpad',
      outputs: { text: { type: 'TEXT', text: 'notes', producedAt: 0 } },
    });
    expect(d.run.executions['input']!.outputs['brief']!.text).toContain('## Context');
    d.agent('specs', { spec: doc('SPEC', 'v1') });
    d.send({ type: 'approval', key: 'approve-spec', decision: 'changes', comment: 'Add R2' });
    expect(d.status('specs')).toBe('running');
    expect(d.run.needs.some((n) => n.kind === 'approval')).toBe(false);
    d.send({ type: 'agent-state', key: 'specs', state: 'idle' });
    const deliver = d.effects.filter((e) => e.type === 'deliver' && e.key === 'specs').at(-1) as { text?: string };
    expect(deliver.text).toContain('Add R2');
    d.send({ type: 'delivered', key: 'specs' });
    d.send({ type: 'submit', key: 'specs', outputs: { spec: doc('SPEC', 'v2 with R2') }, summary: 'revised' });
    expect(d.run.executions['approve-spec']!.inputs['document']![0]!.content).toBe('v2 with R2');
    expect(d.run.needs.some((n) => n.kind === 'approval')).toBe(true);
    d.send({ type: 'approval', key: 'approve-spec', decision: 'approve' });
    // Save to file is a service builtin.
    expect(d.effects.some((e) => e.type === 'run-builtin' && e.key === 'save')).toBe(true);
    d.send({
      type: 'builtin-done',
      key: 'save',
      outputs: {
        document: doc('SPEC', 'v2 with R2'),
        files: { type: 'FILES', files: ['docs/specs/x.md'], producedAt: 0 },
      },
    });
    expect(d.run.status).toBe('done');
    expect(d.run.results[0]!.value.content).toBe('v2 with R2');
  });

  it('rejecting stops the run', () => {
    const d = new Driver(builtinWorkflow('feature')!, { input: 'x' }).start();
    d.agent('specs', { spec: doc('SPEC', 's') });
    d.send({ type: 'approval', key: 'approve-spec', decision: 'reject' });
    expect(d.run.status).toBe('stopped');
    expect(d.effects.some((e) => e.type === 'finish' && e.outcome === 'stopped')).toBe(true);
  });

  it('a bypassed approval passes the document; a muted node skips its required consumers', () => {
    const wf = freezeWorkflow(builtinWorkflow('feature')!, { modes: { 'approve-spec': 'bypassed', specs: 'muted' } });
    const d = new Driver(wf, { input: 'x' }).start();
    expect(d.status('specs')).toBe('muted');
    expect(d.status('approve-spec')).toBe('skipped');
    expect(d.status('implement')).toBe('skipped');
    expect(d.run.status).toBe('done');

    const wf2 = freezeWorkflow(builtinWorkflow('feature')!, { modes: { 'approve-spec': 'bypassed' } });
    const d2 = new Driver(wf2, { input: 'x' }).start();
    d2.agent('specs', { spec: doc('SPEC', 'the spec') });
    expect(d2.status('approve-spec')).toBe('bypassed');
    expect(d2.takeStarts()).toContain('implement');
    expect(d2.run.executions['implement']!.inputs['spec']![0]!.content).toBe('the spec');
  });

  it('reminds an idle agent twice, then checks the fallback file, then needs the user', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: 'q' }).start();
    d.send({ type: 'node-started', key: 'research-code', terminalId: 't1' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'idle' });
    d.send({ type: 'delivered', key: 'research-code' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'working' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'idle' });
    const tick = () => {
      d.now += REMINDER_IDLE_MS + 1;
      d.send({ type: 'tick' });
    };
    tick();
    expect(d.run.executions['research-code']!.agent!.reminders).toBe(1);
    expect(d.effects.filter((e) => e.type === 'deliver' && e.key === 'research-code')).toHaveLength(2);
    d.send({ type: 'delivered', key: 'research-code' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'working' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'idle' });
    tick();
    d.send({ type: 'delivered', key: 'research-code' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'working' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'idle' });
    tick();
    expect(d.effects.some((e) => e.type === 'check-fallback' && e.key === 'research-code')).toBe(true);
    d.send({ type: 'fallback-missing', key: 'research-code' });
    expect(d.status('research-code')).toBe('waiting-user');
    expect(d.run.needs.some((n) => n.kind === 'agent-stuck')).toBe(true);
  });

  it('an agent that exits fails its node; retry starts it again; the run fails only when nothing else runs', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: 'q' }).start();
    d.takeStarts();
    d.send({ type: 'node-started', key: 'research-code', terminalId: 't1' });
    d.send({ type: 'agent-state', key: 'research-code', state: 'exited' });
    expect(d.status('research-code')).toBe('failed');
    expect(d.run.status).toBe('running');
    d.send({ type: 'retry', key: 'research-code' });
    expect(d.takeStarts()).toEqual(['research-code']);
    expect(d.run.executions['research-code']!.attempts).toBe(2);
  });

  it('stop marks running nodes stopped', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: 'q' }).start();
    d.send({ type: 'stop' });
    expect(d.run.status).toBe('stopped');
    expect(d.status('research-code')).toBe('stopped');
    expect(d.effects.some((e) => e.type === 'stop-all')).toBe(true);
  });

  it('pause holds new starts until resumed', () => {
    const wf = builtinWorkflow('research')!;
    const d = new Driver({ ...wf, settings: { ...wf.settings, maxConcurrentAgents: 1 } }, { question: 'q' }).start();
    const [first] = d.takeStarts();
    d.send({ type: 'pause' });
    d.agent(first!, { report: doc('RESEARCH', 'r') });
    expect(d.takeStarts()).toEqual([]);
    d.send({ type: 'resume' });
    expect(d.takeStarts()).toHaveLength(1);
  });

  it('an empty input fails the Input node', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: '  ' }).start();
    expect(d.status('question')).toBe('failed');
    expect(d.run.status).toBe('failed');
  });

  it('interrupted runs mark running agents stopped and can be retried', () => {
    const d = new Driver(builtinWorkflow('research')!, { question: 'q' }).start();
    d.takeStarts();
    d.send({ type: 'node-started', key: 'research-code', terminalId: 't1', cliSessionId: 'sess-1' });
    d.send({ type: 'interrupted' });
    expect(d.run.status).toBe('interrupted');
    d.send({ type: 'retry' });
    expect(d.run.status).toBe('running');
    const resumed = d.effects.filter((e) => e.type === 'start-agent' && e.key === 'research-code').at(-1);
    expect(resumed).toMatchObject({ resumeSessionId: 'sess-1' });
  });

  it('a pause at the cost limit needs the user', () => {
    const wf = builtinWorkflow('research')!;
    const d = new Driver({ ...wf, settings: { ...wf.settings, maxCostUsd: 1 } }, { question: 'q' }).start();
    d.send({ type: 'usage', costs: { 'research-code': { costUsd: 1.5, tokens: 10 } } });
    expect(d.run.status).toBe('paused');
    expect(d.run.needs.some((n) => n.kind === 'limit')).toBe(true);
    d.send({ type: 'continue-limit' });
    expect(d.run.status).toBe('running');
  });
  it('a message queued while another is typed is delivered after it', () => {
    const d = new Driver(builtinWorkflow('spec-only')!, { input: 'more' }).start();
    d.send({ type: 'builtin-done', key: 'scratchpad', outputs: { text: { type: 'TEXT', text: 'n', producedAt: 0 } } });
    d.send({ type: 'node-started', key: 'specs', terminalId: 't', cliSessionId: 's' });
    d.send({ type: 'agent-state', key: 'specs', state: 'idle' });
    d.send({ type: 'ask', key: 'specs', questionId: 'q1', question: 'Which format?' });
    // The assignment is being typed; the user's answer arrives meanwhile.
    d.send({ type: 'answer', questionId: 'q1', answer: 'CSV', deliver: true });
    expect(d.run.executions['specs']!.agent!.pending).toContain('CSV');
    d.effects = [];
    d.send({ type: 'delivered', key: 'specs' });
    expect(d.run.executions['specs']!.agent!.pending).toContain('CSV');
    expect(d.effects).toContainEqual(expect.objectContaining({ type: 'deliver', key: 'specs' }));
    expect((d.effects.find((e) => e.type === 'deliver') as { text?: string }).text).toContain('CSV');
    d.send({ type: 'delivered', key: 'specs' });
    expect(d.run.executions['specs']!.agent!.pending).toBeUndefined();
  });

  it('a retried revision creates its approval again; a retry keeps what the run cost', () => {
    const d = new Driver(builtinWorkflow('spec-only')!, { input: 'more' }).start();
    d.send({ type: 'builtin-done', key: 'scratchpad', outputs: { text: { type: 'TEXT', text: 'n', producedAt: 0 } } });
    d.agent('specs', { spec: doc('SPEC', 'v1') });
    d.send({ type: 'usage', costs: { specs: { costUsd: 2, tokens: 100 } } });
    expect(d.run.costUsd).toBe(2);
    d.send({ type: 'approval', key: 'approve-spec', decision: 'changes', comment: 'Add R2' });
    d.send({ type: 'agent-state', key: 'specs', state: 'exited' });
    expect(d.status('specs')).toBe('failed');
    d.send({ type: 'retry', key: 'specs' });
    // The approval waits for the new document (it is created again once specs submits).
    expect(d.run.executions['approve-spec']).toBeUndefined();
    expect(d.run.costUsd).toBe(2);
    d.takeStarts();
    d.send({ type: 'node-started', key: 'specs', terminalId: 't2', cliSessionId: 'other' });
    d.send({ type: 'usage', costs: { specs: { costUsd: 0.5, tokens: 10 } } });
    expect(d.run.costUsd).toBe(2.5);
    d.send({ type: 'agent-state', key: 'specs', state: 'idle' });
    d.send({ type: 'delivered', key: 'specs' });
    d.send({ type: 'submit', key: 'specs', outputs: { spec: doc('SPEC', 'v2') }, summary: 'again' });
    expect(d.status('approve-spec')).toBe('waiting-user');
    expect(d.run.executions['approve-spec']!.inputs['document']![0]!.content).toBe('v2');
    expect(d.run.needs.some((n) => n.kind === 'approval')).toBe(true);
  });

  it('a skipped revision asks the approval again', () => {
    const d = new Driver(builtinWorkflow('spec-only')!, { input: 'more' }).start();
    d.send({ type: 'builtin-done', key: 'scratchpad', outputs: { text: { type: 'TEXT', text: 'n', producedAt: 0 } } });
    d.agent('specs', { spec: doc('SPEC', 'v1') });
    d.send({ type: 'approval', key: 'approve-spec', decision: 'changes', comment: 'Add R2' });
    d.send({ type: 'agent-state', key: 'specs', state: 'exited' });
    d.send({ type: 'skip', key: 'specs' });
    expect(d.run.needs.filter((n) => n.kind === 'approval').map((n) => n.key)).toEqual(['approve-spec']);
    d.send({ type: 'approval', key: 'approve-spec', decision: 'approve' });
    expect(d.status('approve-spec')).toBe('done');
  });

  it('a loop failing at its limit starts nothing more; a late tick leaves a finished run alone', () => {
    const wf = builtinWorkflow('review-fix')!;
    const failing = {
      ...wf,
      groups: wf.groups.map((g) =>
        g.loop ? { ...g, loop: { ...g.loop, maxIterations: 1, finalCheck: false, onLimit: 'fail' as const } } : g,
      ),
      settings: { ...wf.settings, maxDurationMin: 1 },
    };
    const d = new Driver(failing, { intent: 'x' }).start();
    d.send({ type: 'builtin-done', key: 'changes', outputs: { changes: changes('T1', ['a.ts']) } });
    d.takeStarts();
    d.agent('review#1', { review: review('changes'), changes: changes('T1', ['a.ts']) });
    d.takeStarts();
    d.agent('fix#1', { changes: changes('T2', ['a.ts']), notes: doc('DOCUMENT', 'fixed') });
    expect(d.run.status).toBe('failed');
    expect(d.takeStarts()).toEqual([]);
    expect(Object.values(d.run.executions).some((x) => x.status === 'starting')).toBe(false);
    d.now += 5 * 60_000;
    d.send({ type: 'tick' });
    expect(d.run.status).toBe('failed');
  });

  it('skips the final check when the checking node depends on a writer of its own iteration', () => {
    const wf = builtinWorkflow('review-fix')!;
    // Review checks the edit of the same iteration (edit → review, not carried): the last edit was already checked.
    const link = (id: string, from: [string, string], to: [string, string]) => ({ id, from, to });
    const plain = {
      ...wf,
      nodes: wf.nodes.map((n) => (n.id === 'fix' ? { ...n, type: 'oxy.agent', widgets: { access: 'edit' } } : n)),
      links: [
        ...wf.links.filter((l) => l.from[0] !== 'fix' && l.to[0] !== 'fix' && l.to[1] !== 'changes'),
        link('p1', ['changes', 'changes'], ['fix', 'changes']),
        link('p2', ['fix', 'changes'], ['review', 'changes']),
        link('p3', ['review', 'changes'], ['commit', 'changes']),
        link('p4', ['commit', 'changes'], ['summary', 'changes']),
      ],
      groups: wf.groups.map((g) => (g.loop ? { ...g, loop: { ...g.loop, maxIterations: 1, finalCheck: true } } : g)),
    };
    const d = new Driver(plain, { intent: 'x' }).start();
    d.send({ type: 'builtin-done', key: 'changes', outputs: { changes: changes('T1', ['a.ts']) } });
    expect(d.takeStarts()).toEqual(['fix#1']);
    d.agent('fix#1', { changes: changes('T2', ['a.ts']), notes: doc('DOCUMENT', 'fixed') });
    expect(d.takeStarts()).toEqual(['review#1']);
    d.agent('review#1', { review: review('changes'), changes: changes('T2', ['a.ts']) });
    // No check-only iteration that could never run: the loop asks at its limit.
    expect(d.run.loops['review-loop']!.checkOnly).toBeFalsy();
    expect(d.run.needs.some((n) => n.kind === 'loop-limit')).toBe(true);
    expect(d.run.status).toBe('running');
  });
});
