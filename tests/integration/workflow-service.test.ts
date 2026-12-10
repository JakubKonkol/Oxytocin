import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentInfoWithTerminal } from '@shared/domain/agent';
import type { TerminalInfo } from '@shared/domain/terminal';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import type { WorkflowRun } from '@shared/workflows/schema';
import * as workflowGit from '../../src/workspace-host/git/workflow-git';
import {
  WORKFLOW_TOKEN_ENV,
  WorkflowService,
  type WorkflowServiceDeps,
} from '../../src/main/services/workflows/workflow-service';

/**
 * The Workflows service end to end with fake terminals: a scripted "agent" answers each assignment by calling the
 * MCP tools, on a real git repository (snapshots, CHANGESET values, cleanup of `.oxy/workflows`).
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

type Handler = (o: { key: string; nodeType: string; token: string; text: string }) => Promise<void>;

class Harness {
  readonly terminals = new Map<string, TerminalInfo>();
  private readonly agentStates = new Map<string, AgentInfoWithTerminal>();
  private agentListener: ((list: AgentInfoWithTerminal[]) => void) | undefined;
  readonly tokenOf = new Map<string, string>();
  readonly pastes: { terminalId: string; text: string }[] = [];
  /** The environment each agent terminal was started with. */
  readonly envs: Record<string, string | null>[] = [];
  /** Settings → AI agents: added accounts and API profiles by launch id. */
  readonly aiLaunches = new Map<string, Record<string, string | null>>();
  scratchpad = '# Notes\n\nSome scratchpad text.\n';
  service!: WorkflowService;
  handler: Handler = () => Promise.resolve();
  /** While set, starting a terminal waits for it (a slow shell start). */
  createGate: Promise<void> | undefined;
  creating = 0;
  private n = 0;

  constructor(
    readonly root: string,
    readonly dir: string,
  ) {}

  deps(): WorkflowServiceDeps {
    const off = () => ({ dispose() {} });
    return {
      dir: this.dir,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      settings: () => ({}) as ReturnType<WorkflowServiceDeps['settings']>,
      projects: { get: (id) => (id === 'p' ? { id: 'p', name: 'P', rootPath: this.root } : undefined) },
      terminals: {
        create: async (req) => {
          this.creating++;
          if (this.createGate) await this.createGate;
          const id = `t${++this.n}`;
          this.envs.push(req.env ?? {});
          const info = { id, state: 'running', projectId: req.projectId } as unknown as TerminalInfo;
          this.terminals.set(id, info);
          const token = req.env?.[WORKFLOW_TOKEN_ENV] ?? '';
          this.tokenOf.set(id, token);
          setTimeout(() => {
            // The CLI connects to the MCP endpoint, then waits for input.
            this.service.describe(token);
            this.setAgent(id, 'idle');
          }, 10);
          return info;
        },
        get: (id) => this.terminals.get(id),
        kill: (id) => {
          const t = this.terminals.get(id);
          if (t) this.terminals.set(id, { ...t, state: 'exited' });
          this.agentStates.delete(id);
          return Promise.resolve();
        },
        close: (id) => {
          this.terminals.delete(id);
          this.agentStates.delete(id);
          return Promise.resolve();
        },
        onDidUpdate: off,
        onDidRemove: off,
      },
      agents: {
        list: () => [...this.agentStates.values()],
        onDidUpdate: (l) => {
          this.agentListener = l;
          return { dispose() {} };
        },
      },
      pty: {
        paste: (id, text) => {
          this.pastes.push({ terminalId: id, text });
          this.setAgent(id, 'working');
          const token = this.tokenOf.get(id)!;
          const who = this.service.describe(token);
          setTimeout(() => {
            void (async () => {
              if (who) {
                const run = this.service.get(who.runId);
                const nodeId = run?.executions[who.key]?.nodeId;
                const nodeType = run?.workflow.nodes.find((n) => n.id === nodeId)?.type;
                if (nodeType) await this.handler({ key: who.key, nodeType, token, text });
              }
              if (this.terminals.get(id)?.state === 'running') this.setAgent(id, 'idle');
            })();
          }, 20);
          return Promise.resolve();
        },
        write: () => Promise.resolve(),
        text: () => Promise.resolve(''),
        onActivity: off,
      },
      workspace: ((method: string, params: never) => {
        const map: Record<string, (p: never) => unknown> = {
          'workflow:head': workflowGit.headOf,
          'workflow:snapshot': workflowGit.snapshot,
          'workflow:diffFiles': workflowGit.diffFiles,
          'workflow:diffPatch': workflowGit.diffPatch,
          'workflow:fileInTree': workflowGit.fileInTree,
          'workflow:refTree': workflowGit.refTree,
          'workflow:commitCheck': workflowGit.commitCheck,
        };
        return Promise.resolve(map[method]!(params));
      }) as WorkflowServiceDeps['workspace'],
      mcp: {
        url: () => 'http://127.0.0.1:1/mcp/workflows',
        status: () => ({ enabled: true, running: true, error: null }),
        endSessions: () => {},
      },
      detect: () => Promise.resolve({ installed: true }),
      aiAgents: {
        exists: (id) => Promise.resolve(this.aiLaunches.has(id)),
        prepare: (id) => Promise.resolve(this.aiLaunches.has(id) ? { env: this.aiLaunches.get(id)! } : undefined),
      },
      scratchpad: { get: () => this.scratchpad, set: (_p, t) => void (this.scratchpad = t) },
      notify: () => {},
      platform: 'linux',
      tickMs: 50,
    };
  }

  setAgent(terminalId: string, state: 'idle' | 'working'): void {
    this.agentStates.set(terminalId, {
      terminalId,
      agentId: 'claude-code',
      displayName: 'Claude Code',
      provider: 'anthropic',
      pid: 1,
      state,
      stateSource: 'hook',
      since: Date.now(),
    } as AgentInfoWithTerminal);
    this.agentListener?.([...this.agentStates.values()]);
  }

  submit(token: string, args: Record<string, unknown>) {
    return this.service.callTool('oxy_workflow_submit', args, { token, signal: new AbortController().signal });
  }

  async waitFor(runId: string, pred: (r: WorkflowRun) => boolean, what: string): Promise<WorkflowRun> {
    for (let i = 0; i < 600; i++) {
      const r = this.service.get(runId);
      if (r && pred(r)) return r;
      await new Promise((res) => setTimeout(res, 25));
    }
    const r = this.service.get(runId);
    throw new Error(
      `Timed out waiting for ${what}: ${JSON.stringify({ status: r?.status, needs: r?.needs, events: r?.events.slice(-8) })}`,
    );
  }
}

const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? '').join('');

describe('WorkflowService', () => {
  let root: string;
  let dir: string;
  let h: Harness;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-svc-')));
    dir = await mkdtemp(join(tmpdir(), 'oxy-wf-store-'));
    git(root, 'init', '-q', '-b', 'main');
    await writeFile(join(root, 'a.txt'), 'one\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'init');
    h = new Harness(root, dir);
    h.service = new WorkflowService(h.deps());
    await h.service.ready;
  });

  afterEach(async () => {
    h.service.dispose();
    await h.service.flush();
    await rm(root, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  it('runs "Spec only": scratchpad, a spec with a requested change, approval, saved file', async () => {
    let specRound = 0;
    h.handler = async ({ nodeType, token, text }) => {
      if (nodeType !== 'oxy.specs') return;
      specRound += 1;
      if (specRound === 1) {
        expect(text).toContain('assignment.md');
        // Missing sections are refused with a list of what to fix.
        const bad = await h.submit(token, { summary: 'x', outputs: { spec: { content: '# Spec\n' } } });
        expect(textOf(bad)).toContain('misses the section');
      } else expect(text).toContain('requested changes');
      const content = `# Login spec\n\n## Goal\nLog in.\n\n## Requirements\n- R1 ${specRound === 1 ? 'Email' : 'Email and SSO'}\n\n## Acceptance criteria\n- works\n`;
      const ok = await h.submit(token, { summary: 'Spec written.', outputs: { spec: { content } } });
      expect(textOf(ok)).toContain('Accepted');
    };
    const run = await h.service.start({
      projectId: 'p',
      workflow: builtinWorkflow('spec-only'),
      inputs: { input: 'Add a login page' },
    });
    await h.waitFor(run.id, (x) => x.needs.some((n) => n.kind === 'approval'), 'the approval');
    const assignment = await readFile(
      join(root, '.oxy', 'workflows', 'runs', run.id, 'nodes', 'specs', 'assignment.md'),
      'utf8',
    );
    expect(assignment).toContain('Outputs to submit');
    expect(await readFile(join(root, '.oxy', 'workflows', '.gitignore'), 'utf8')).toBe('*\n');
    expect(h.service.approve(run.id, { key: 'approve-spec', decision: 'changes', comment: 'Add SSO' })).toEqual({});
    await h.waitFor(run.id, (x) => specRound === 2 && x.needs.some((n) => n.kind === 'approval'), 'the revised spec');
    expect(h.service.approve(run.id, { key: 'approve-spec', decision: 'approve' })).toEqual({});
    const r = await h.waitFor(run.id, (x) => x.status === 'done', 'the end of the run');
    const saved = r.executions['save']!.outputs['files']!.files![0]!;
    expect(saved).toMatch(/^docs\/specs\/\d{4}-\d{2}-\d{2}-login-spec\.md$/);
    expect(await readFile(join(root, saved), 'utf8')).toContain('Email and SSO');
    expect(r.results[0]?.value.content).toContain('Email and SSO');
    // The input node got the scratchpad as context.
    expect(r.executions['input']!.outputs['brief']!.text).toContain('Some scratchpad text');
    // A successful run removes its folder (and .oxy, which held nothing else).
    await h.waitFor(run.id, (x) => x.filesRemoved === true, 'the cleanup');
    await expect(stat(join(root, '.oxy'))).rejects.toThrow();
  });

  it('runs "Feature": changes are snapshots, review ⇄ fix loops, the HEAD guard and "no changes" are enforced', async () => {
    let reviews = 0;
    h.handler = async ({ nodeType, key, token }) => {
      switch (nodeType) {
        case 'oxy.specs':
          await h.submit(token, {
            summary: 's',
            outputs: { spec: { content: '## Goal\ng\n## Requirements\n- R1 b.txt\n## Acceptance criteria\n- ok\n' } },
          });
          return;
        case 'oxy.implement': {
          const none = await h.submit(token, { summary: 'i', outputs: { notes: { content: 'notes' } } });
          expect(textOf(none)).toContain('No changes found');
          await writeFile(join(root, 'b.txt'), 'new file\n');
          await writeFile(join(root, 'a.txt'), 'one\ntwo\n');
          git(root, 'commit', '-qam', 'sneaky');
          const moved = await h.submit(token, { summary: 'i', outputs: { notes: { content: 'notes' } } });
          expect(textOf(moved)).toContain('HEAD changed');
          git(root, 'reset', '-q', '--soft', 'HEAD~1');
          git(root, 'reset', '-q');
          expect(textOf(await h.submit(token, { summary: 'i', outputs: { notes: { content: 'n' } } }))).toContain(
            'Accepted',
          );
          return;
        }
        case 'oxy.review': {
          reviews += 1;
          const diff = await readFile(
            join(root, '.oxy', 'workflows', 'runs', h.service.list('p')[0]!.id, 'nodes', key, 'in', 'changes.diff'),
            'utf8',
          );
          expect(diff).toContain('b.txt');
          const verdict = reviews === 1 ? 'changes' : 'approve';
          const r = await h.submit(token, {
            summary: 'r',
            verdict,
            findings: reviews === 1 ? [{ severity: 'major', message: 'Missing newline handling' }] : [],
            outputs: { review: { content: `## Verdict\n${verdict}\n## Findings\n- x\n` } },
          });
          expect(textOf(r)).toContain('Accepted');
          return;
        }
        case 'oxy.fix':
          await writeFile(join(root, 'b.txt'), 'new file, fixed\n');
          await h.submit(token, { summary: 'f', outputs: { notes: { content: 'fixed' } } });
          return;
        case 'oxy.summary':
          await h.submit(token, { summary: 'done', outputs: { summary: { content: '## What changed\nb.txt\n' } } });
          return;
      }
    };
    const run = await h.service.start({
      projectId: 'p',
      workflow: builtinWorkflow('feature'),
      inputs: { input: 'Add b.txt' },
    });
    await h.waitFor(run.id, (x) => x.needs.some((n) => n.kind === 'approval'), 'the spec approval');
    h.service.approve(run.id, { key: 'approve-spec', decision: 'approve' });
    const r = await h.waitFor(run.id, (x) => x.status === 'done', 'the end of the run');
    expect(reviews).toBe(2);
    expect(r.executions['fix#1']?.status).toBe('done');
    const changes = r.executions['fix#1']!.outputs['changes']!.changeset!;
    expect(changes.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt']);
    expect(changes.baseTree).toBe(r.workspace!.baseline!.tree);
    expect(r.executions['commit']?.status).toBe('bypassed');
    expect(r.results.some((x) => x.value.content?.includes('What changed'))).toBe(true);
    // The run never touched the user's index or HEAD.
    expect(git(root, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
    expect(git(root, 'diff', '--cached', '--name-only').trim()).toBe('');
  });

  it('marks active runs as interrupted after a restart', async () => {
    h.handler = () => new Promise(() => undefined);
    const run = await h.service.start({
      projectId: 'p',
      workflow: builtinWorkflow('research'),
      inputs: { question: 'Q?' },
    });
    await h.waitFor(
      run.id,
      (x) => Object.values(x.executions).filter((e) => e.agent?.delivered).length >= 2,
      'the agents to get their assignments',
    );
    h.service.dispose();
    await h.service.flush();
    const second = new WorkflowService({ ...h.deps(), tickMs: 0 });
    h.service = second;
    await second.ready;
    expect(second.get(run.id)?.status).toBe('interrupted');
  });

  it('a run stopped while its agents start leaves no agent running; a waiting question is released', async () => {
    let release = () => {};
    h.createGate = new Promise((r) => (release = r));
    const run = await h.service.start({
      projectId: 'p',
      workflow: builtinWorkflow('research'),
      inputs: { question: 'Q?' },
    });
    for (let i = 0; i < 200 && h.creating < 3; i++) await new Promise((r) => setTimeout(r, 10));
    expect(h.creating).toBe(3);
    expect((await h.service.command(run.id, { type: 'stop' })).error).toBeUndefined();
    release();
    for (let i = 0; i < 200 && h.terminals.size < 3; i++) await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 200 && [...h.terminals.values()].some((t) => t.state === 'running'); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect([...h.terminals.values()].map((t) => t.state)).toEqual(['exited', 'exited', 'exited']);
    for (const token of h.tokenOf.values()) expect(h.service.describe(token)).toBeNull();
    expect(h.service.get(run.id)?.status).toBe('stopped');

    // An agent waiting for an answer is released when its run stops.
    h.createGate = undefined;
    let asked: Promise<unknown> | undefined;
    h.handler = ({ token }) => {
      asked = h.service.callTool(
        'oxy_workflow_ask',
        { question: 'Which?', wait_seconds: 300 },
        { token, signal: new AbortController().signal },
      );
      return new Promise(() => undefined);
    };
    const second = await h.service.start({
      projectId: 'p',
      workflow: builtinWorkflow('research'),
      inputs: { question: 'Q?' },
    });
    await h.waitFor(second.id, (x) => x.needs.some((n) => n.kind === 'question'), 'a question');
    await h.service.command(second.id, { type: 'stop' });
    const answer = (await asked) as { content: { text?: string }[] };
    expect(textOf(answer as Parameters<typeof textOf>[0])).toContain('No answer');
  });

  it('starts an agent on an added account from Settings → AI agents; a removed one is reported before the run', async () => {
    h.aiLaunches.set('ai:account:work', {
      CLAUDE_CONFIG_DIR: '/accounts/work',
      ANTHROPIC_API_KEY: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
    });
    const base = builtinWorkflow('spec-only')!;
    const workflow = {
      ...base,
      defaults: { ...base.defaults, agent: { launch: 'claude-code' as const, launchId: 'ai:account:work' } },
    };
    h.handler = () => new Promise(() => undefined);
    const run = await h.service.start({ projectId: 'p', workflow, inputs: { input: 'Add a login page' } });
    await h.waitFor(run.id, (x) => x.executions['specs']?.agent?.terminalId !== undefined, 'the agent');
    // The account's environment, with Oxytocin's own variables on top.
    expect(h.envs[0]).toMatchObject({
      CLAUDE_CONFIG_DIR: '/accounts/work',
      ANTHROPIC_API_KEY: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
    });
    expect(h.envs[0]![WORKFLOW_TOKEN_ENV]).toBeTruthy();
    expect(h.service.get(run.id)!.executions['specs']!.agent!.spec.launchId).toBe('ai:account:work');
    await h.service.command(run.id, { type: 'stop' });

    h.aiLaunches.clear();
    const problems = await h.service.check('p', workflow);
    expect(problems.find((p) => p.severity === 'error')?.message).toContain('account or API profile no longer exists');
    await expect(h.service.start({ projectId: 'p', workflow, inputs: { input: 'Again' } })).rejects.toThrow(
      'no longer exists',
    );
  });
});
