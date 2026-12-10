import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { AgentInfoWithTerminal } from '@shared/domain/agent';
import type { AgentLive, EnsembleAgent, EnsembleCli } from '@shared/domain/ensemble';
import type { McpToolResult } from '@shared/domain/mcp';
import type { Settings } from '@shared/domain/settings';
import type { CreateTerminalRequest, TerminalInfo } from '@shared/domain/terminal';
import { CLI_INFO } from '@shared/ensemble/clis';
import { OxyError } from '@shared/errors';
import type { Logger } from '@shared/logging/logger';
import type { WorkspaceHostMethods } from '@shared/rpc/contracts/workspace-host';
import { type Disposable, DisposableStore } from '@shared/utils/disposable';
import { Emitter } from '@shared/utils/emitter';
import { commandLine, quoteArg, type ShellKind } from '@shared/utils/shell-command';
import { builtinCatalog, type Catalog, str, widgetValue, writesOf } from '@shared/workflows/catalog';
import {
  type EngineEffect,
  type EngineEvent,
  freezeWorkflow,
  initialRun,
  nodeTitleOf,
  reduce,
  tickDue,
} from '@shared/workflows/engine';
import { linksInto, nodeById } from '@shared/workflows/graph';
import { assignmentMessage, type AssignmentInput, assignmentText, systemPromptText } from '@shared/workflows/prompt';
import {
  type AgentSpec,
  type ChangedFile,
  isActiveRunStatus,
  MAX_DOCUMENT_BYTES,
  type NodeExecution,
  type NodeMode,
  type PortValue,
  type WorkflowRun,
  WorkflowSchema,
} from '@shared/workflows/schema';
import { isDocumentType } from '@shared/workflows/types';
import { hasErrors, type Problem, resolveAgent, validate } from '@shared/workflows/validate';
import type { CreateOptions } from '../terminals/terminal-service';
import { buildLaunch, customValues, type LaunchContext, readsPromptFile, sessionName } from '../ensemble/adapters';
import { BLOCKING_PROMPT, deliver, oneLine } from '../ensemble/prompt-delivery';
import {
  ensureNodeDir,
  ensureRunDir,
  nodeRelDir,
  readFallbackOutputs,
  readNodeFile,
  removeRunDir,
  runRelDir,
  safeDir,
  sweepOrphans,
  writeNodeFile,
  writeRunPointer,
} from './oxy-run-files';
import { WorkflowRunStore } from './run-store';
import { checkSubmission, needsVerdict, outputPortsOf, submittedPorts } from './submission';
import { runWorkflowTool, WORKFLOW_INSTRUCTIONS, WORKFLOW_TOOLS } from './workflow-tools';

type WsCall = <M extends Extract<keyof WorkspaceHostMethods, string>>(
  method: M,
  params: Parameters<WorkspaceHostMethods[M]>[0],
  opts?: { timeoutMs?: number },
) => Promise<Awaited<ReturnType<WorkspaceHostMethods[M]>>>;

export const WORKFLOW_MCP_SERVER = 'oxytocin-workflow';
export const WORKFLOW_TOKEN_ENV = 'OXYTOCIN_WORKFLOW_TOKEN';
/** The run's scratchpad snapshot in `run.inputs` (never a node id). */
const SCRATCHPAD_INPUT = '@scratchpad';

export interface WorkflowServiceDeps {
  /** `<userData>/workflows`. */
  dir: string;
  logger: Logger;
  settings(): Settings;
  projects: { get(id: string): { id: string; name: string; rootPath: string } | undefined };
  terminals: {
    create(req: CreateTerminalRequest, opts?: CreateOptions): Promise<TerminalInfo>;
    get(id: string): TerminalInfo | undefined;
    kill(id: string, force?: boolean): Promise<void>;
    close(id: string): Promise<void>;
    onDidUpdate(listener: (info: TerminalInfo) => void): Disposable;
    onDidRemove(listener: (id: string) => void): Disposable;
  };
  agents: {
    list(): AgentInfoWithTerminal[];
    onDidUpdate(listener: (list: AgentInfoWithTerminal[]) => void): Disposable;
  };
  pty: {
    paste(id: string, text: string, submit: boolean): Promise<unknown>;
    write(id: string, data: string): Promise<unknown>;
    text(id: string): Promise<string>;
    onActivity(listener: (e: { id: string; lastOutputAt: number }) => void): Disposable;
  };
  workspace: WsCall;
  mcp: {
    /** `http://127.0.0.1:<port>/mcp/workflows` while the server runs. */
    url(): string | null;
    status(): { enabled: boolean; running: boolean; error: string | null };
    endSessions(token: string): void;
  };
  detect(command: string): Promise<{ installed: boolean; version?: string; problem?: string }>;
  /** Settings → AI agents: the added accounts and API profiles (`ai:account:<id>`, `ai:profile:<id>`). */
  aiAgents?: {
    exists(launchId: string): Promise<boolean>;
    /** Sets the account up and returns the environment its CLI runs with (undefined: it no longer exists). */
    prepare(launchId: string): Promise<{ env?: Record<string, string | null> } | undefined>;
  };
  scratchpad: { get(projectId: string): string; set(projectId: string, text: string): void };
  notify(o: {
    title: string;
    body: string;
    level: 'info' | 'warning' | 'error';
    projectId: string;
    runId: string;
  }): void;
  platform: NodeJS.Platform;
  usage?(
    groups: { key: string; sessionIds: string[]; terminalIds: string[] }[],
  ): Promise<Record<string, { costUsd: number; tokens: number }>>;
  now?: () => number;
  mcpWaitMs?: number;
  /** Background timer period (ms); 0 disables it (tests call `tick()`). */
  tickMs?: number;
}

/** One running agent CLI (by terminal); a session continuation moves it to the next execution. */
interface LiveAgent {
  runId: string;
  key: string;
  terminalId: string;
  cli: EnsembleCli;
  token: string;
  startedAt: number;
  seenAgent: boolean;
  firstSeenAt?: number;
  lastOutputAt: number;
  lastWorkingAt: number;
  reported?: AgentLive;
  /** The last message typed into the terminal (the next one waits for it). */
  delivery: Promise<void>;
  secretFiles: string[];
  mcpSeenAt?: number;
  cliSessionId?: string;
}

/** The working tree when a writer started (for "no changes" and the HEAD guard). */
interface PreSnapshot {
  tree: string;
  head: string | null;
}

const USAGE_POLL_MS = 15_000;
const USAGE_TAIL_MS = 5 * 60_000;
const MCP_WAIT_MS = 20_000;
const PROGRESS_INTERVAL_MS = 3000;
const MAX_INLINE = 300;
const MAX_PATCH_BYTES = 2_000_000;
/** Finished runs kept in the history per project. */
const MAX_FINISHED_RUNS = 50;

export interface StartRunRequest {
  projectId: string;
  workflow: unknown;
  inputs?: Record<string, string>;
  /** The project's scratchpad when the run starts (Scratchpad nodes read it). */
  scratchpad?: string | undefined;
  modes?: Record<string, NodeMode>;
  agents?: Record<string, AgentSpec>;
}

/** Workflows: runs of node graphs. One engine reducer per run; its effects run here (design.md §1). */
export class WorkflowService implements Disposable {
  readonly catalog: Catalog = builtinCatalog();
  private readonly store: WorkflowRunStore;
  private readonly runs = new Map<string, WorkflowRun>();
  private readonly live = new Map<string, LiveAgent>();
  private readonly tokens = new Map<string, LiveAgent>();
  private readonly pre = new Map<string, PreSnapshot>();
  private readonly submitting = new Set<string>();
  private readonly waiters = new Map<string, { runId: string; resolve: (answer: string | null) => void }>();
  private readonly lastProgress = new Map<string, number>();
  private readonly owned = new Set<string>();
  private readonly disposables = new DisposableStore();
  private readonly changeEmitter = new Emitter<WorkflowRun>();
  readonly onDidChange = this.changeEmitter.event;
  private readonly removeEmitter = new Emitter<{ runId: string; projectId: string }>();
  readonly onDidRemove = this.removeEmitter.event;
  private readonly publishTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private agentsByTerminal = new Map<string, AgentInfoWithTerminal>();
  private readonly swept = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastUsagePoll = 0;
  private usagePolling = false;
  private readonly now: () => number;
  readonly ready: Promise<void>;

  constructor(private readonly deps: WorkflowServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.store = new WorkflowRunStore(deps.dir, deps.logger);
    this.ready = this.load();
    this.disposables.add(
      deps.agents.onDidUpdate((list) => {
        this.agentsByTerminal = new Map(list.map((a) => [a.terminalId, a]));
        this.refreshStates();
      }),
    );
    this.disposables.add(deps.terminals.onDidUpdate((info) => this.live.has(info.id) && this.refreshStates()));
    this.disposables.add(
      deps.terminals.onDidRemove((id) => {
        this.owned.delete(id);
        if (this.live.has(id)) this.refreshStates();
      }),
    );
    this.disposables.add(
      deps.pty.onActivity((e) => {
        const a = this.live.get(e.id);
        if (a) a.lastOutputAt = e.lastOutputAt;
      }),
    );
    const tickMs = deps.tickMs ?? 1000;
    if (tickMs > 0) this.timer = setInterval(() => this.tick(), tickMs);
  }

  // ── runs ───────────────────────────────────────────────────────────────────────────────────────────────────

  private async load(): Promise<void> {
    const all = (await this.store.loadAll()).sort((a, b) => b.createdAt - a.createdAt);
    const kept = new Map<string, number>();
    for (const run of all) {
      // The history keeps the newest finished runs of each project (older ones are deleted; their project
      // files are swept when the project opens).
      if (!isActiveRunStatus(run.status)) {
        const n = (kept.get(run.projectId) ?? 0) + 1;
        kept.set(run.projectId, n);
        if (n > MAX_FINISHED_RUNS) {
          await this.store.remove(run.id).catch(() => undefined);
          continue;
        }
      }
      this.runs.set(run.id, run);
      if (isActiveRunStatus(run.status) && run.status !== 'queued') this.dispatch(run.id, { type: 'interrupted' });
    }
  }

  list(projectId?: string): WorkflowRun[] {
    return [...this.runs.values()]
      .filter((r) => !projectId || r.projectId === projectId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(runId: string): WorkflowRun | undefined {
    return this.runs.get(runId);
  }

  private require(runId: string): WorkflowRun {
    const r = this.runs.get(runId);
    if (!r) throw new OxyError('NOT_FOUND', `Workflow run ${runId} not found`);
    return r;
  }

  private publish(runId: string): void {
    if (this.publishTimers.has(runId)) return;
    this.publishTimers.set(
      runId,
      setTimeout(() => {
        this.publishTimers.delete(runId);
        const r = this.runs.get(runId);
        if (r) this.changeEmitter.fire(r);
      }, 120),
    );
  }

  private put(run: WorkflowRun): void {
    this.runs.set(run.id, run);
    this.store.save(run);
    this.publish(run.id);
  }

  /** Validation with the environment (git repository, MCP server, installed CLIs). */
  async check(projectId: string, input: unknown): Promise<Problem[]> {
    const parsed = WorkflowSchema.safeParse(input);
    if (!parsed.success)
      return [
        { severity: 'error', message: `The workflow file is not valid: ${parsed.error.issues[0]?.message ?? ''}` },
      ];
    const wf = parsed.data;
    const project = this.deps.projects.get(projectId);
    const isRepo = project
      ? (
          await this.deps
            .workspace('workflow:head', { gitPath: this.gitPath(), cwd: project.rootPath })
            .catch(() => null)
        )?.isRepo
      : undefined;
    const mcp = this.deps.mcp.status();
    const launches = new Set<EnsembleCli>();
    const aiLaunches: Record<string, boolean> = {};
    for (const n of wf.nodes) {
      const def = this.catalog.get(n.type);
      if (def?.executor.kind !== 'agent' || n.mode !== 'active') continue;
      const spec = resolveAgent(wf, n);
      launches.add(spec.launch);
      if (spec.launchId) aiLaunches[spec.launchId] = (await this.deps.aiAgents?.exists(spec.launchId)) ?? false;
    }
    const clis: Partial<Record<EnsembleCli, boolean>> = {};
    for (const cli of launches)
      if (cli !== 'custom')
        clis[cli] = (await this.deps.detect(this.commandFor(cli)).catch(() => ({ installed: false }))).installed;
    return validate(wf, this.catalog, {
      ...(isRepo !== undefined ? { isRepo } : {}),
      mcp: { enabled: mcp.enabled, running: mcp.running },
      clis,
      aiLaunches,
    });
  }

  async start(o: StartRunRequest): Promise<WorkflowRun> {
    await this.ready;
    const project = this.deps.projects.get(o.projectId);
    if (!project) throw new OxyError('NOT_FOUND', 'Project not found');
    const parsed = WorkflowSchema.safeParse(o.workflow);
    if (!parsed.success) throw new OxyError('INVALID', 'The workflow is not valid.');
    const mcp = this.deps.mcp.status();
    if (!mcp.enabled || !mcp.running)
      throw new OxyError(
        'INVALID',
        mcp.enabled
          ? `Oxytocin's MCP server is not running${mcp.error ? `: ${mcp.error}` : ''}. Agents need it to submit their outputs.`
          : 'Turn on Oxytocin\'s MCP server ("mcp.enabled" in Settings): workflow agents need it to submit their outputs.',
      );
    const workflow = freezeWorkflow(parsed.data, {
      ...(o.modes ? { modes: o.modes } : {}),
      ...(o.agents ? { agents: o.agents } : {}),
    });
    const problems = (await this.check(o.projectId, workflow)).filter((p) => p.severity === 'error');
    if (hasErrors(problems)) throw new OxyError('INVALID', problems.map((p) => p.message).join(' '));
    const busy = this.list(o.projectId).find((r) => isActiveRunStatus(r.status));
    if (busy)
      throw new OxyError(
        'INVALID',
        `"${busy.workflow.name}" is still running in this project: stop it or wait for it to finish (one run per project in this beta).`,
      );
    const id = this.newRunId();
    const inputs = { ...(o.inputs ?? {}), ...(o.scratchpad !== undefined ? { [SCRATCHPAD_INPUT]: o.scratchpad } : {}) };
    const run = initialRun({ id, projectId: o.projectId, workflow, inputs, now: this.now() });
    this.put(run);
    this.dispatch(id, { type: 'start' });
    return this.runs.get(id)!;
  }

  private newRunId(): string {
    const d = new Date(this.now());
    const p = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
    let id: string;
    do id = `run-${stamp}-${randomBytes(2).toString('hex')}`;
    while (this.runs.has(id));
    return id;
  }

  /** User commands: pause, resume, stop, retry, skip, remind, continue past a limit. */
  async command(
    runId: string,
    c:
      | { type: 'pause' | 'resume' | 'stop' | 'continue-limit' }
      | { type: 'retry'; key?: string | undefined }
      | { type: 'skip' | 'remind'; key: string },
  ): Promise<{ error?: string }> {
    const run = this.require(runId);
    // A run whose files were cleaned up (keepFiles) gets its folder and inputs back before nodes start again.
    if ((c.type === 'retry' || c.type === 'skip') && run.filesRemoved) {
      const restored = await this.restoreRunFiles(run).then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
      if (restored) return { error: `The run's files could not be restored: ${restored}` };
    }
    if (c.type === 'retry' && c.key === undefined) {
      const r = this.require(runId);
      if (r.status === 'interrupted' || r.status === 'failed') {
        const mcp = this.deps.mcp.status();
        if (!mcp.enabled || !mcp.running) return { error: "Oxytocin's MCP server is not running." };
      }
    }
    const event: EngineEvent = c.type === 'retry' ? { type: 'retry', ...(c.key ? { key: c.key } : {}) } : c;
    const result = this.dispatch(runId, event);
    return result.error ? { error: result.error } : {};
  }

  private async restoreRunFiles(run: WorkflowRun): Promise<void> {
    const root = this.rootOf(run);
    await this.writeRunFiles(root, run);
    const latest = this.runs.get(run.id);
    if (latest?.filesRemoved) this.put({ ...latest, filesRemoved: false });
  }

  private async writeRunFiles(root: string, run: WorkflowRun): Promise<void> {
    await writeRunPointer(root, run.id, { workflow: run.workflow.name, startedAt: run.startedAt ?? this.now() });
    const dir = await ensureRunDir(root, run.id);
    await mkdir(join(dir, 'inputs'), { recursive: true });
    for (const [nodeId, text] of Object.entries(run.inputs))
      await writeFile(join(dir, 'inputs', `${nodeId.replace(/^@/, '')}.md`), text).catch(() => undefined);
  }

  approve(
    runId: string,
    o: { key: string; decision: 'approve' | 'changes' | 'reject'; comment?: string; content?: string },
  ): { error?: string } {
    const result = this.dispatch(runId, {
      type: 'approval',
      key: o.key,
      decision: o.decision,
      ...(o.comment ? { comment: o.comment } : {}),
      ...(o.content !== undefined ? { content: o.content } : {}),
    });
    return result.error ? { error: result.error } : {};
  }

  loopDecision(runId: string, groupId: string, decision: 'one-more' | 'continue' | 'stop'): { error?: string } {
    const result = this.dispatch(runId, { type: 'loop-decision', groupId, decision });
    return result.error ? { error: result.error } : {};
  }

  answer(runId: string, questionId: string, answer: string): { error?: string } {
    const waiter = this.waiters.get(questionId);
    const result = this.dispatch(runId, { type: 'answer', questionId, answer, deliver: !waiter });
    return result.error ? { error: result.error } : {};
  }

  async remove(runId: string): Promise<void> {
    const r = this.require(runId);
    if (isActiveRunStatus(r.status)) this.dispatch(runId, { type: 'stop' });
    await this.stopAll(runId, true);
    const project = this.deps.projects.get(r.projectId);
    if (project) await removeRunDir(project.rootPath, runId).catch(() => undefined);
    this.runs.delete(runId);
    this.forgetRunState(runId);
    const timer = this.publishTimers.get(runId);
    if (timer) clearTimeout(timer);
    this.publishTimers.delete(runId);
    await this.store.remove(runId);
    this.removeEmitter.fire({ runId, projectId: r.projectId });
  }

  // ── the engine ────────────────────────────────────────────────────────────────────────────────────────────

  private dispatch(runId: string, event: EngineEvent): { error?: string } {
    const before = this.runs.get(runId);
    if (!before) return { error: 'The run no longer exists.' };
    const result = reduce(before, event, this.now(), this.catalog);
    if (result.error) return { error: result.error };
    const changed =
      event.type !== 'tick' ||
      result.effects.length > 0 ||
      result.run.eventCount !== before.eventCount ||
      result.run.status !== before.status ||
      result.run.needs.length !== before.needs.length;
    if (changed) this.put(result.run);
    else this.runs.set(runId, result.run);
    if (result.effects.length) {
      const effects = result.effects;
      queueMicrotask(() => {
        for (const effect of effects)
          void this.runEffect(runId, effect).catch((e: unknown) =>
            this.deps.logger.error(`Workflow effect ${effect.type} failed`, e),
          );
      });
    }
    return {};
  }

  private async runEffect(runId: string, effect: EngineEffect): Promise<void> {
    switch (effect.type) {
      case 'prepare-workspace':
        return this.prepareWorkspace(runId);
      case 'start-agent':
        return this.startAgent(runId, effect);
      case 'deliver':
        return this.deliver(runId, effect.key, effect.text, effect.assignment === true);
      case 'stop-agent':
        return this.stopAgent(runId, effect.key, effect.close);
      case 'stop-all':
        return this.stopAll(runId, false);
      case 'run-builtin':
        return this.runBuiltin(runId, effect.key);
      case 'check-fallback':
        return this.checkFallback(runId, effect.key);
      case 'question-answered': {
        const waiter = this.waiters.get(effect.questionId);
        if (waiter) {
          this.waiters.delete(effect.questionId);
          waiter.resolve(effect.answer || null);
        }
        return;
      }
      case 'notify': {
        const r = this.runs.get(runId);
        if (r)
          this.deps.notify({
            title: effect.title,
            body: effect.body,
            level: effect.level,
            projectId: r.projectId,
            runId,
          });
        return;
      }
      case 'finish':
        return this.finish(runId, effect.outcome);
    }
  }

  // ── workspace ─────────────────────────────────────────────────────────────────────────────────────────────

  private gitPath(): string {
    return this.deps.settings()['git.path'] ?? 'git';
  }

  private rootOf(run: WorkflowRun): string {
    const root = run.workspace?.path ?? this.deps.projects.get(run.projectId)?.rootPath;
    if (!root) throw new Error('The project is no longer open in Oxytocin.');
    return root;
  }

  private async prepareWorkspace(runId: string): Promise<void> {
    const run = this.require(runId);
    const project = this.deps.projects.get(run.projectId);
    if (!project) {
      this.dispatch(runId, { type: 'workspace-failed', error: 'The project is no longer open in Oxytocin.' });
      return;
    }
    try {
      await this.sweep(project.id, project.rootPath);
      const gitPath = this.gitPath();
      const cwd = project.rootPath;
      const head = await this.deps.workspace('workflow:head', { gitPath, cwd });
      let baseline: { tree: string; dirtyFiles: string[] } | undefined;
      if (head.isRepo) {
        await mkdir(this.store.tmpDir, { recursive: true });
        const snap = await this.deps.workspace(
          'workflow:snapshot',
          { gitPath, cwd, tmpDir: this.store.tmpDir },
          { timeoutMs: 120_000 },
        );
        const dirty = await this.deps.workspace('workflow:diffFiles', {
          gitPath,
          cwd,
          base: snap.headTree,
          head: snap.tree,
        });
        baseline = { tree: snap.tree, dirtyFiles: dirty.map((f) => f.path) };
      }
      await this.writeRunFiles(cwd, run);
      this.dispatch(runId, {
        type: 'workspace-ready',
        workspace: {
          mode: 'current-checkout',
          path: cwd,
          isRepo: head.isRepo,
          ...(head.branch ? { branch: head.branch } : {}),
          ...(head.head ? { head: head.head } : {}),
          ...(baseline ? { baseline } : {}),
        },
      });
    } catch (e) {
      this.dispatch(runId, { type: 'workspace-failed', error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Once per project and session: run folders no run owns any more. */
  private async sweep(projectId: string, root: string): Promise<void> {
    if (this.swept.has(projectId)) return;
    this.swept.add(projectId);
    const keep = new Set(
      this.list(projectId)
        .filter((r) => !r.filesRemoved)
        .map((r) => r.id),
    );
    await sweepOrphans(root, keep).catch(() => undefined);
  }

  private async snapshot(run: WorkflowRun): Promise<{ tree: string; head: string | null; headTree: string }> {
    await mkdir(this.store.tmpDir, { recursive: true });
    return this.deps.workspace(
      'workflow:snapshot',
      { gitPath: this.gitPath(), cwd: this.rootOf(run), tmpDir: this.store.tmpDir },
      { timeoutMs: 120_000 },
    );
  }

  private async changesetOf(run: WorkflowRun, baseTree: string, tree: string): Promise<PortValue['changeset']> {
    const files = await this.deps.workspace('workflow:diffFiles', {
      gitPath: this.gitPath(),
      cwd: this.rootOf(run),
      base: baseTree,
      head: tree,
    });
    const baseline = run.workspace?.baseline;
    const dirty = new Set(baseline && baseline.tree === baseTree ? baseline.dirtyFiles : []);
    const out: ChangedFile[] = files.map((f) => ({ ...f, ...(dirty.has(f.path) ? { overlapping: true } : {}) }));
    return {
      baseTree,
      tree,
      files: out,
      stat: { add: out.reduce((s, f) => s + (f.add ?? 0), 0), del: out.reduce((s, f) => s + (f.del ?? 0), 0) },
    };
  }

  private forgetRunState(runId: string): void {
    for (const k of [...this.pre.keys()]) if (k.startsWith(`${runId}/`)) this.pre.delete(k);
    for (const k of [...this.lastProgress.keys()]) if (k.startsWith(`${runId}/`)) this.lastProgress.delete(k);
  }

  private async finish(runId: string, outcome: 'success' | 'failure' | 'stopped'): Promise<void> {
    await this.store.removeSecrets(runId);
    this.forgetRunState(runId);
    const run = this.runs.get(runId);
    if (!run) return;
    const keep = run.workflow.settings.keepFiles;
    const remove = keep === 'never' || (keep === 'on-failure' && outcome === 'success');
    if (!remove) return;
    const root = run.workspace?.path ?? this.deps.projects.get(run.projectId)?.rootPath;
    if (root) await removeRunDir(root, runId).catch(() => undefined);
    const latest = this.runs.get(runId);
    if (latest) this.put({ ...latest, filesRemoved: true });
  }

  // ── agents ────────────────────────────────────────────────────────────────────────────────────────────────

  private commandFor(cli: EnsembleCli): string {
    const settings = this.deps.settings() as Record<string, unknown>;
    const configured =
      (settings['workflows.commands'] as Record<string, string> | undefined)?.[cli] ??
      (settings['ensemble.commands'] as Record<string, string> | undefined)?.[cli];
    return configured?.trim() || CLI_INFO[cli].command;
  }

  private exec(runId: string, key: string): { run: WorkflowRun; x: NodeExecution } | undefined {
    const run = this.runs.get(runId);
    const x = run?.executions[key];
    return run && x ? { run, x } : undefined;
  }

  private nodeTitle(run: WorkflowRun, nodeId: string): string {
    return nodeTitleOf(run.workflow, this.catalog, nodeId);
  }

  private async startAgent(runId: string, effect: Extract<EngineEffect, { type: 'start-agent' }>): Promise<void> {
    const key = effect.key;
    const found = this.exec(runId, key);
    if (!found?.x.agent) return;
    const { run, x } = found;
    const node = nodeById(run.workflow, x.nodeId)!;
    const def = this.catalog.get(node.type)!;
    const spec = x.agent!.spec;
    try {
      const root = this.rootOf(run);
      const writes = writesOf(def, node.widgets);
      if (writes && run.workspace?.isRepo) {
        const snap = await this.snapshot(run);
        if (!this.stillStarting(runId, key, x)) return;
        this.pre.set(`${runId}/${key}`, { tree: snap.tree, head: snap.head });
      }
      await ensureNodeDir(root, runId, key);
      await this.writeAssignment(runId, key);

      // Session continuation: the running CLI takes the next assignment.
      if (effect.continueTerminalId) {
        const a = this.live.get(effect.continueTerminalId);
        if (a && a.runId === runId) {
          a.key = key;
          a.reported = undefined;
          this.dispatch(runId, {
            type: 'node-started',
            key,
            terminalId: a.terminalId,
            ...(a.cliSessionId ? { cliSessionId: a.cliSessionId } : {}),
          });
          this.refreshStates();
          return;
        }
      }

      const url = this.deps.mcp.url();
      if (!url) throw new Error("Oxytocin's MCP server is not running (Settings → mcp.enabled).");
      const agentsDir = join(this.store.privateDir(runId), 'agents');
      await mkdir(agentsDir, { recursive: true });
      const fileKey = key.replace(/[^\w-]/g, '_');
      const promptFile = join(agentsDir, `${fileKey}.prompt.md`);
      const prompt = systemPromptText({
        workflow: run.workflow,
        node,
        catalog: this.catalog,
        assignmentPath: `${nodeRelDir(runId, key)}/assignment.md`,
        scratchPath: `${nodeRelDir(runId, key)}/scratch/`,
      });
      await writeFile(promptFile, prompt);
      if (!readsPromptFile(spec.launch)) await writeNodeFile(root, runId, key, '', 'instructions.md', prompt);
      // An added account or API profile: its environment (config folder, API and key) goes to the terminal.
      const account = spec.launchId ? await this.deps.aiAgents?.prepare(spec.launchId) : undefined;
      if (spec.launchId && !account)
        throw new Error('Its AI agent account or API profile no longer exists (Settings → AI agents).');
      const accountEnv = account?.env ?? {};
      const token = randomBytes(24).toString('base64url');
      const readOnly = !writes;
      const agent: EnsembleAgent = {
        id: 'node',
        name: this.nodeTitle(run, x.nodeId).slice(0, 40),
        role: { preset: 'custom', label: 'Workflow node', color: 'blue' },
        cli: spec.launch,
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.effort ? { effort: spec.effort } : {}),
        permissionMode: spec.permissionMode ?? (writes ? 'acceptEdits' : 'default'),
        readOnly,
        rolePrompt: '',
        extraArgs: spec.extraArgs ?? [],
        env: {},
        ...(spec.customCommand ? { customCommand: spec.customCommand } : {}),
      };
      const ctx: LaunchContext = {
        command: spec.launch === 'custom' ? (spec.customCommand ?? '') : this.commandFor(spec.launch),
        promptFile,
        configFile: join(agentsDir, `${fileKey}.mcp.json`),
        mcpUrl: url,
        token,
        sessionId: randomUUID(),
        ...(effect.resumeSessionId && CLI_INFO[spec.launch].resume ? { resumeSessionId: effect.resumeSessionId } : {}),
        sessionName: sessionName(run.workflow.name, this.nodeTitle(run, x.nodeId)).replace(/^ens:/, 'wf:'),
        mcpServerName: WORKFLOW_MCP_SERVER,
        tokenEnv: WORKFLOW_TOKEN_ENV,
        ...(node.type === 'oxy.research' ? { allowedTools: ['WebFetch', 'WebSearch'] } : {}),
        ...(spec.launch === 'claude-code'
          ? { cliPermissionMode: await this.claudePermissionMode(accountEnv['CLAUDE_CONFIG_DIR'] ?? undefined) }
          : {}),
      };
      const launch = buildLaunch(agent, ctx);
      if (!launch.command) throw new Error(`No command for ${CLI_INFO[spec.launch].displayName}.`);
      for (const f of launch.files) {
        await mkdir(dirname(f.path), { recursive: true });
        await writeFile(f.path, f.content, f.secret ? { mode: 0o600 } : {});
        if (f.secret) await chmod(f.path, 0o600).catch(() => undefined);
      }
      const custom = spec.launch === 'custom' ? customValues(agent, ctx) : undefined;
      const info = await this.deps.terminals.create(
        {
          projectId: run.projectId,
          cwd: root,
          userTitle: `${this.nodeTitle(run, x.nodeId)} · ${run.workflow.name}`.slice(0, 80),
          env: { ...accountEnv, ...launch.env },
          background: true,
        },
        {
          initialCommandFor: (shellType) => {
            const shell: ShellKind = shellType;
            const head = custom
              ? launch.command.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) =>
                  name in custom ? quoteArg(custom[name as keyof typeof custom], shell) : m,
                )
              : launch.command;
            return commandLine(head, launch.args, shell);
          },
        },
      );
      this.owned.add(info.id);
      // The run was stopped or deleted (or the node skipped) while the terminal started: nothing may keep running.
      if (!this.stillStarting(runId, key, x)) {
        await this.deps.terminals.kill(info.id).catch(() => undefined);
        for (const f of launch.files) if (f.secret) await rm(f.path, { force: true }).catch(() => undefined);
        return;
      }
      const live: LiveAgent = {
        runId,
        key,
        terminalId: info.id,
        cli: spec.launch,
        token,
        startedAt: this.now(),
        seenAgent: false,
        lastOutputAt: 0,
        lastWorkingAt: 0,
        delivery: Promise.resolve(),
        secretFiles: launch.files.filter((f) => f.secret).map((f) => f.path),
        ...(launch.cliSessionId ? { cliSessionId: launch.cliSessionId } : {}),
      };
      this.live.set(info.id, live);
      this.tokens.set(token, live);
      this.dispatch(runId, {
        type: 'node-started',
        key,
        terminalId: info.id,
        ...(launch.cliSessionId ? { cliSessionId: launch.cliSessionId } : {}),
      });
    } catch (e) {
      this.dispatch(runId, { type: 'node-start-failed', key, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Whether the node's execution still waits for the agent this call is starting. */
  private stillStarting(runId: string, key: string, started: NodeExecution): boolean {
    const now = this.exec(runId, key)?.x;
    return (
      !!now && now.status === 'starting' && now.attempts === started.attempts && now.startedAt === started.startedAt
    );
  }

  /** The `defaultMode` of Claude Code's settings (of an added account: its config folder). */
  private async claudePermissionMode(configDir?: string): Promise<string | undefined> {
    const dir = configDir || process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');
    try {
      const json = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as {
        permissions?: { defaultMode?: unknown };
        defaultMode?: unknown;
      };
      const mode = json.permissions?.defaultMode ?? json.defaultMode;
      return typeof mode === 'string' ? mode : undefined;
    } catch {
      return undefined;
    }
  }

  /** Writes `assignment.md` with the node's inputs materialized as files in `in/`. */
  private async writeAssignment(runId: string, key: string): Promise<string> {
    const { run, x } = this.exec(runId, key)!;
    const root = this.rootOf(run);
    const node = nodeById(run.workflow, x.nodeId)!;
    const def = this.catalog.get(node.type)!;
    const inputs: AssignmentInput[] = [];
    const overlapping = new Set<string>();
    let allowed: string[] | undefined;
    for (const p of def.inputs) {
      const values = x.inputs[p.name] ?? [];
      if (values.length === 0) continue;
      const items: AssignmentInput['items'] = [];
      for (const [i, v] of values.entries()) {
        const suffix = values.length > 1 ? `-${i + 1}` : '';
        const note = v.from && values.length > 1 ? this.nodeTitle(run, v.from.split('#')[0]!) : undefined;
        const withNote = <T extends object>(o: T) => (note ? { ...o, note } : o);
        if (v.type === 'CHANGESET' && v.changeset) {
          const cs = v.changeset;
          const patch = await this.deps.workspace('workflow:diffPatch', {
            gitPath: this.gitPath(),
            cwd: root,
            base: cs.baseTree,
            head: cs.tree,
            maxBytes: MAX_PATCH_BYTES,
          });
          const diffPath = await writeNodeFile(
            root,
            runId,
            key,
            'in',
            `${p.name}${suffix}.diff`,
            patch.patch + (patch.truncated ? '\n… (truncated)\n' : ''),
          );
          const list = cs.files
            .map(
              (f) =>
                `${f.status}\t${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}\t+${f.add ?? 0} -${f.del ?? 0}${f.overlapping ? '\t(overlapping)' : ''}`,
            )
            .join('\n');
          const filesPath = await writeNodeFile(root, runId, key, 'in', `${p.name}${suffix}.files.txt`, list + '\n');
          items.push(
            withNote({
              text: `${cs.files.length} file${cs.files.length === 1 ? '' : 's'}, +${cs.stat.add} −${cs.stat.del} — diff: \`${diffPath}\`, files: \`${filesPath}\``,
            }),
          );
          for (const f of cs.files) if (f.overlapping) overlapping.add(f.path);
          if (node.type === 'oxy.commit') {
            const includeBaseline = widgetValue(def, node.widgets, 'includeBaselineFiles') === true;
            allowed = [
              ...(allowed ?? []),
              ...cs.files.filter((f) => includeBaseline || !f.overlapping).flatMap((f) => [f.path]),
            ];
          }
          continue;
        }
        if (v.type === 'FILES') {
          items.push(withNote({ text: (v.files ?? []).join(', ') || '(none)' }));
          continue;
        }
        if (v.type === 'COMMIT') {
          items.push(withNote({ text: `${str(v.meta?.['sha'], '')} ${str(v.meta?.['message'], '')}`.trim() }));
          continue;
        }
        const text = v.content ?? v.text ?? '';
        if (v.file && v.content !== undefined) {
          items.push(withNote({ path: v.file }));
          continue;
        }
        if (!isDocumentType(v.type) && text.length <= MAX_INLINE && !text.includes('\n')) {
          items.push(withNote({ text }));
          continue;
        }
        items.push(withNote({ path: await writeNodeFile(root, runId, key, 'in', `${p.name}${suffix}.md`, text) }));
      }
      inputs.push({ port: p, items });
    }
    const loop = Object.entries(run.loops).find(([gid]) =>
      run.workflow.groups.some((g) => g.id === gid && g.nodes.includes(node.id)),
    )?.[1];
    const text = assignmentText({
      nodeTitle: this.nodeTitle(run, node.id),
      iteration: x.iteration,
      maxIterations: loop?.limit,
      inputs,
      outputs: outputPortsOf(run.workflow, this.catalog, node.id),
      verdict: needsVerdict(run.workflow, this.catalog, node.id),
      writes: writesOf(def, node.widgets) && node.type !== 'oxy.commit',
      extraInstructions: str(node.widgets['instructions'], ''),
      scratchPath: `${nodeRelDir(runId, key)}/scratch/`,
      outPath: `${nodeRelDir(runId, key)}/out/`,
      extras: [],
      overlapping: [...overlapping],
      ...(node.type === 'oxy.commit' ? { allowedFiles: [...new Set(allowed ?? [])] } : {}),
      mayAsk: true,
    });
    await writeNodeFile(root, runId, key, '', 'assignment.md', text);
    return text;
  }

  private liveOf(runId: string, key: string): LiveAgent | undefined {
    for (const a of this.live.values()) if (a.runId === runId && a.key === key) return a;
    return undefined;
  }

  private revoke(a: LiveAgent): void {
    this.tokens.delete(a.token);
    this.deps.mcp.endSessions(a.token);
  }

  private async stopAgent(runId: string, key: string, close: boolean): Promise<void> {
    for (const [id, a] of [...this.live]) {
      if (a.runId !== runId || a.key !== key) continue;
      this.live.delete(id);
      this.revoke(a);
      await (close ? this.deps.terminals.close(id) : this.deps.terminals.kill(id)).catch(() => undefined);
    }
  }

  private async stopAll(runId: string, close: boolean): Promise<void> {
    for (const [id, a] of [...this.live]) {
      if (a.runId !== runId) continue;
      this.live.delete(id);
      this.revoke(a);
      await (close ? this.deps.terminals.close(id) : this.deps.terminals.kill(id)).catch(() => undefined);
    }
    const run = this.runs.get(runId);
    if (close && run)
      for (const x of Object.values(run.executions))
        for (const t of x.agent?.usedTerminals ?? []) await this.deps.terminals.close(t).catch(() => undefined);
    // A finished run has no needs left: an agent waiting for an answer is released by the run, not by its needs.
    for (const [id, waiter] of [...this.waiters])
      if (waiter.runId === runId) {
        this.waiters.delete(id);
        waiter.resolve(null);
      }
  }

  private effectiveState(a: LiveAgent): AgentLive {
    const term = this.deps.terminals.get(a.terminalId);
    if (!term || term.state !== 'running') return 'exited';
    const now = this.now();
    const info = this.agentsByTerminal.get(a.terminalId);
    const heuristic = CLI_INFO[a.cli].states === 'heuristic';
    if (info) {
      a.seenAgent = true;
      a.firstSeenAt ??= now;
      if (info.state === 'working' || info.state === 'idle' || info.state === 'waiting') return info.state;
      if (heuristic && now - a.lastOutputAt >= 3000 && now - a.firstSeenAt >= 2000) return 'idle';
      return 'starting';
    }
    if (a.seenAgent) return 'exited';
    if (a.cli === 'custom') {
      if (a.lastOutputAt === 0 || now - a.startedAt < 3000) return 'starting';
      return now - a.lastOutputAt < 1500 ? 'working' : 'idle';
    }
    return 'starting';
  }

  private refreshStates(): void {
    for (const a of [...this.live.values()]) {
      const state = this.effectiveState(a);
      if (state === 'working') a.lastWorkingAt = this.now();
      if (state === a.reported) continue;
      a.reported = state;
      this.dispatch(a.runId, { type: 'agent-state', key: a.key, state: state === 'unknown' ? 'starting' : state });
      if (state === 'exited') {
        this.live.delete(a.terminalId);
        this.revoke(a);
      }
    }
  }

  private async deliver(runId: string, key: string, extra: string | undefined, assignment: boolean): Promise<void> {
    const a = this.liveOf(runId, key);
    if (!a) {
      this.dispatch(runId, { type: 'delivery-failed', key, error: 'The agent is not running.' });
      return;
    }
    // One message at a time per terminal: a second one waits for the first (never dropped).
    const run = a.delivery
      .then(() => this.deliverTo(a, runId, key, extra, assignment))
      .catch((e: unknown) => {
        this.dispatch(runId, { type: 'delivery-failed', key, error: e instanceof Error ? e.message : String(e) });
      });
    a.delivery = run.catch(() => undefined);
    return run;
  }

  private async deliverTo(
    a: LiveAgent,
    runId: string,
    key: string,
    extra: string | undefined,
    assignment: boolean,
  ): Promise<void> {
    if (a.mcpSeenAt === undefined) await this.waitForMcp(a);
    if (!this.live.has(a.terminalId)) {
      this.dispatch(runId, { type: 'delivery-failed', key, error: 'The agent is not running.' });
      return;
    }
    const screen = await this.deps.pty.text(a.terminalId).catch(() => '');
    if (BLOCKING_PROMPT.test(screen.split('\n').slice(-25).join('\n'))) {
      this.dispatch(runId, {
        type: 'delivery-failed',
        key,
        error: 'a question is open in its terminal (trust, login, yes/no): answer it there, then retry',
      });
      return;
    }
    const found = this.exec(runId, key);
    if (!found) return;
    const parts: string[] = [];
    if (assignment) {
      const path = `${nodeRelDir(runId, key)}/assignment.md`;
      if (!readsPromptFile(a.cli))
        parts.push(`[Workflow] First read your instructions in ${nodeRelDir(runId, key)}/instructions.md.`);
      parts.push(
        assignmentMessage({
          nodeTitle: this.nodeTitle(found.run, found.x.nodeId),
          iteration: found.x.iteration,
          assignmentPath: path,
        }),
      );
    }
    if (extra) parts.push(extra);
    const text = parts.join(' ');
    const result = await deliver(text, {
      precise: CLI_INFO[a.cli].states === 'registry',
      state: () => (this.live.has(a.terminalId) ? this.effectiveState(a) : 'exited'),
      lastOutputAt: () => a.lastOutputAt,
      lastWorkingAt: () => a.lastWorkingAt,
      paste: async (t) => {
        await this.deps.pty.paste(a.terminalId, this.deps.platform === 'win32' ? oneLine(t) : t, true);
      },
      enter: async () => {
        await this.deps.pty.write(a.terminalId, '\r');
      },
    });
    if (result.ok) this.dispatch(runId, { type: 'delivered', key });
    else this.dispatch(runId, { type: 'delivery-failed', key, error: result.error });
  }

  private async waitForMcp(a: LiveAgent): Promise<void> {
    const until = this.now() + (this.deps.mcpWaitMs ?? MCP_WAIT_MS);
    while (a.mcpSeenAt === undefined && this.live.has(a.terminalId) && this.now() < until)
      await new Promise((r) => setTimeout(r, 200));
    if (a.mcpSeenAt !== undefined) await new Promise((r) => setTimeout(r, 500));
  }

  ownsTerminal(id: string): boolean {
    return this.owned.has(id);
  }

  // ── submissions ───────────────────────────────────────────────────────────────────────────────────────────

  /** Validates a submission, captures the working tree for writers and completes the node. */
  private async acceptSubmission(
    runId: string,
    key: string,
    raw: Record<string, unknown>,
    fromFile: boolean,
  ): Promise<{ error?: string }> {
    const found = this.exec(runId, key);
    if (!found) return { error: 'This node no longer exists.' };
    const { run, x } = found;
    if (x.status !== 'running' && x.status !== 'waiting-user')
      return { error: 'This node is not waiting for a submit.' };
    const id = `${runId}/${key}`;
    if (this.submitting.has(id)) return { error: 'A submit of this node is being processed.' };
    this.submitting.add(id);
    try {
      const node = nodeById(run.workflow, x.nodeId)!;
      const def = this.catalog.get(node.type)!;
      const root = this.rootOf(run);
      const ports = outputPortsOf(run.workflow, this.catalog, node.id);
      const files: Record<string, string> = {};
      const outputs = (raw['outputs'] ?? {}) as Record<string, { path?: unknown }>;
      if (outputs && typeof outputs === 'object')
        for (const [port, v] of Object.entries(outputs))
          if (v && typeof v.path === 'string') {
            const text = await readNodeFile(root, runId, key, v.path, MAX_DOCUMENT_BYTES);
            if (text !== undefined) files[port] = text;
          }
      const check = checkSubmission(raw, {
        ports,
        verdict: needsVerdict(run.workflow, this.catalog, node.id),
        files,
        now: this.now(),
        from: key,
      });
      if (!check.ok) return { error: `Not accepted:\n- ${check.errors.join('\n- ')}\nFix these and submit again.` };
      const values = check.outputs;
      for (const [port, v] of Object.entries(values))
        if (v.content !== undefined) v.file = await writeNodeFile(root, runId, key, 'out', `${port}.md`, v.content);

      const writes = writesOf(def, node.widgets);
      if (writes && run.workspace?.isRepo && run.workspace.baseline) {
        const pre = this.pre.get(id);
        const snap = await this.snapshot(run);
        const isCommit = node.type === 'oxy.commit';
        if (!isCommit && pre && snap.head !== pre.head)
          return {
            error:
              'HEAD changed: this node must not commit, reset or switch branches. Undo the commit (keep the changes in the working tree), then submit again.',
          };
        if (!isCommit && pre && pre.tree === snap.tree && !check.submission.confirmNoChanges)
          return {
            error:
              'No changes found in the working tree. If nothing needs to change, say so in `summary` and submit again with `confirmNoChanges: true`.',
          };
        const inputChanges = Object.values(x.inputs)
          .flat()
          .find((v) => v.type === 'CHANGESET' && v.changeset);
        if (isCommit) {
          const includeBaseline = widgetValue(def, node.widgets, 'includeBaselineFiles') === true;
          const allowed = (inputChanges?.changeset?.files ?? [])
            .filter((f) => includeBaseline || !f.overlapping)
            .flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
          const commit = await this.deps.workspace('workflow:commitCheck', {
            gitPath: this.gitPath(),
            cwd: root,
            oldHead: pre?.head ?? run.workspace.head ?? null,
            allowed,
          });
          if (!commit.ok) return { error: `The commit is not accepted: ${commit.error ?? 'unknown problem'}` };
          values['commit'] = {
            type: 'COMMIT',
            text: `${commit.sha ?? ''} ${commit.message ?? ''}`.trim(),
            meta: { sha: commit.sha, message: commit.message, files: commit.files },
            producedAt: this.now(),
            from: key,
          };
          if (inputChanges) values['changes'] = { ...inputChanges, from: key, producedAt: this.now() };
        } else {
          const baseTree = inputChanges?.changeset?.baseTree ?? run.workspace.baseline.tree;
          const changeset = await this.changesetOf(run, baseTree, snap.tree);
          for (const p of ports)
            if (p.type === 'CHANGESET')
              values[p.name] = { type: 'CHANGESET', changeset, producedAt: this.now(), from: key };
        }
      }
      // Read-only nodes pass their CHANGESET input through (Review → Fix).
      const passThrough = Object.values(x.inputs)
        .flat()
        .find((v) => v.type === 'CHANGESET' && v.changeset);
      for (const p of ports)
        if (p.type === 'CHANGESET' && !values[p.name] && passThrough)
          values[p.name] = { ...passThrough, from: key, producedAt: this.now() };
      const latest = this.exec(runId, key);
      if (!latest || (latest.x.status !== 'running' && latest.x.status !== 'waiting-user'))
        return { error: 'This node is not waiting for a submit.' };
      const result = this.dispatch(runId, {
        type: 'submit',
        key,
        outputs: values,
        summary: check.submission.summary,
        ...(fromFile ? { fromFile: true } : {}),
      });
      return result.error ? { error: result.error } : {};
    } catch (e) {
      return { error: `The submit could not be processed: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      this.submitting.delete(id);
    }
  }

  /** The agent stopped without submitting: outputs written to `out/<port>.md` are accepted as a submit. */
  private async checkFallback(runId: string, key: string): Promise<void> {
    const found = this.exec(runId, key);
    if (!found) return;
    const { run, x } = found;
    try {
      const ports = submittedPorts(outputPortsOf(run.workflow, this.catalog, x.nodeId));
      const texts = await readFallbackOutputs(
        this.rootOf(run),
        runId,
        key,
        ports.map((p) => p.name),
        MAX_DOCUMENT_BYTES,
      );
      const verdictNeeded = needsVerdict(run.workflow, this.catalog, x.nodeId);
      const all = Object.values(texts).join('\n');
      const verdict = /verdict\W{0,10}(approve|changes)/i.exec(all)?.[1]?.toLowerCase();
      const ready = ports.length > 0 && ports.every((p) => texts[p.name]) && (!verdictNeeded || verdict);
      const writes = (() => {
        const node = nodeById(run.workflow, x.nodeId);
        const def = node ? this.catalog.get(node.type) : undefined;
        return !!node && !!def && writesOf(def, node.widgets);
      })();
      if (ready || (ports.length === 0 && writes && !verdictNeeded)) {
        const raw: Record<string, unknown> = {
          summary: 'Accepted from the output files (the agent did not call oxy_workflow_submit).',
          outputs: Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, { content: v }])),
          confirmNoChanges: true,
          ...(verdictNeeded && verdict
            ? {
                verdict,
                ...(verdict === 'changes'
                  ? { findings: [{ severity: 'major', message: 'See the review document.' }] }
                  : {}),
              }
            : {}),
        };
        const r = await this.acceptSubmission(runId, key, raw, true);
        if (!r.error) return;
      }
    } catch (e) {
      this.deps.logger.warn(`Checking the fallback files of ${runId}/${key} failed`, e);
    }
    this.dispatch(runId, { type: 'fallback-missing', key });
  }

  // ── built-in nodes ────────────────────────────────────────────────────────────────────────────────────────

  private async runBuiltin(runId: string, key: string): Promise<void> {
    const found = this.exec(runId, key);
    if (!found) return;
    const { run, x } = found;
    const node = nodeById(run.workflow, x.nodeId)!;
    const def = this.catalog.get(node.type)!;
    const now = this.now();
    const first = (port: string) => x.inputs[port]?.[0];
    try {
      const root = this.rootOf(run);
      let outputs: Record<string, PortValue>;
      switch (def.executor.kind === 'builtin' ? def.executor.id : '') {
        case 'scratchpad': {
          const all = run.inputs[SCRATCHPAD_INPUT] ?? this.deps.scratchpad.get(run.projectId);
          const section = (first('section')?.text ?? '').trim();
          const text = section ? scratchpadSection(all, section) : all;
          if (!text.trim())
            throw new Error(section ? `The scratchpad has no section "${section}".` : 'The scratchpad is empty.');
          outputs = { text: { type: 'TEXT', text, producedAt: now } };
          break;
        }
        case 'file': {
          const paths = first('path')?.files ?? [];
          if (paths.length === 0) throw new Error('No file path.');
          const parts: string[] = [];
          for (const p of paths) {
            const content = await readProjectFile(root, p);
            parts.push(paths.length > 1 ? `## ${p}\n\n${content}` : content);
          }
          outputs = {
            document: { type: 'DOCUMENT', content: parts.join('\n\n'), producedAt: now },
            files: { type: 'FILES', files: paths, producedAt: now },
          };
          break;
        }
        case 'git-changes': {
          if (!run.workspace?.isRepo) throw new Error('The project is not a Git repository.');
          const scope = str(widgetValue(def, node.widgets, 'scope'), 'uncommitted');
          const ref = (first('ref')?.text ?? '').trim();
          const snap = await this.snapshot(run);
          const base =
            scope === 'branch'
              ? await this.deps.workspace('workflow:refTree', {
                  gitPath: this.gitPath(),
                  cwd: root,
                  ref: ref || 'main',
                  mergeBase: true,
                })
              : ref && linksInto(run.workflow, node.id, 'ref').length > 0
                ? await this.deps.workspace('workflow:refTree', {
                    gitPath: this.gitPath(),
                    cwd: root,
                    ref,
                    mergeBase: false,
                  })
                : snap.headTree;
          const changeset = await this.changesetOf(run, base, snap.tree);
          if (!changeset?.files.length) throw new Error('There are no changes to work on.');
          // The user chose these changes as the subject: none of them is "overlapping".
          changeset.files = changeset.files.map(({ overlapping: _o, ...f }) => f);
          outputs = { changes: { type: 'CHANGESET', changeset, producedAt: now } };
          break;
        }
        case 'save-file': {
          const doc = first('document');
          const content = doc?.content ?? doc?.text ?? '';
          const template = str(widgetValue(def, node.widgets, 'path'), 'docs/{{workflow}}/{{date}}-{{slug}}.md');
          const rel = await saveDocument(root, {
            template,
            content,
            workflow: run.workflow.name,
            overwrite: widgetValue(def, node.widgets, 'ifExists') === 'overwrite',
            now,
          });
          outputs = {
            ...(doc ? { document: doc } : {}),
            files: { type: 'FILES', files: [rel], producedAt: now },
          };
          break;
        }
        case 'to-scratchpad': {
          const v = first('text');
          const text = v?.text ?? v?.content ?? '';
          const mode = str(widgetValue(def, node.widgets, 'mode'), 'append');
          const current = this.deps.scratchpad.get(run.projectId);
          const stamp = new Date(now).toISOString().slice(0, 16).replace('T', ' ');
          this.deps.scratchpad.set(
            run.projectId,
            mode === 'replace'
              ? text
              : `${current.trimEnd()}${current.trim() ? '\n\n' : ''}## ${run.workflow.name} — ${stamp}\n\n${text}\n`,
          );
          outputs = v ? { text: v } : {};
          break;
        }
        default:
          throw new Error(`Unknown built-in node ${node.type}.`);
      }
      this.dispatch(runId, { type: 'builtin-done', key, outputs });
    } catch (e) {
      this.dispatch(runId, { type: 'builtin-failed', key, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ── timers, costs ─────────────────────────────────────────────────────────────────────────────────────────

  tick(): void {
    this.refreshStates();
    for (const r of this.runs.values()) if (tickDue(r)) this.dispatch(r.id, { type: 'tick' });
    if (this.now() - this.lastUsagePoll >= USAGE_POLL_MS) void this.pollUsage();
  }

  async pollUsage(): Promise<void> {
    if (!this.deps.usage || this.usagePolling) return;
    this.lastUsagePoll = this.now();
    const now = this.now();
    const runs = [...this.runs.values()].filter(
      (r) => isActiveRunStatus(r.status) || (r.endedAt !== undefined && now - r.endedAt < USAGE_TAIL_MS),
    );
    const groups = runs.flatMap((r) =>
      Object.values(r.executions)
        .filter((x) => x.agent?.usedTerminals?.length || x.agent?.usedSessions?.length)
        .map((x) => ({
          key: `${r.id}/${x.key}`,
          sessionIds: x.agent?.usedSessions ?? [],
          terminalIds: x.agent?.usedTerminals ?? [],
        })),
    );
    if (groups.length === 0) return;
    this.usagePolling = true;
    try {
      const totals = await this.deps.usage(groups);
      const byRun = new Map<string, Record<string, { costUsd: number; tokens: number }>>();
      for (const [k, t] of Object.entries(totals)) {
        const slash = k.indexOf('/');
        const runId = k.slice(0, slash);
        const costs = byRun.get(runId) ?? {};
        costs[k.slice(slash + 1)] = t;
        byRun.set(runId, costs);
      }
      for (const [runId, costs] of byRun) {
        const run = this.runs.get(runId);
        if (!run) continue;
        const grew = Object.entries(costs).some(([key, t]) => {
          const a = run.executions[key]?.agent;
          return a && (t.costUsd > (a.costUsd ?? 0) || t.tokens > (a.tokens ?? 0));
        });
        if (grew) this.dispatch(runId, { type: 'usage', costs });
      }
    } catch {
      // The Usage Monitor is off or still starting.
    } finally {
      this.usagePolling = false;
    }
  }

  // ── MCP (oxy_workflow_*) ─────────────────────────────────────────────────────────────────────────────────

  describe(token: string): { label: string; projectId: string; terminalId: string; runId: string; key: string } | null {
    const a = this.tokens.get(token);
    if (!a) return null;
    a.mcpSeenAt ??= this.now();
    const run = this.runs.get(a.runId);
    const x = run?.executions[a.key];
    if (!run || !x) return null;
    return {
      label: `${this.nodeTitle(run, x.nodeId)} · ${run.workflow.name}`,
      projectId: run.projectId,
      terminalId: a.terminalId,
      runId: run.id,
      key: a.key,
    };
  }

  tools() {
    return WORKFLOW_TOOLS;
  }

  instructions(): string {
    return WORKFLOW_INSTRUCTIONS;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    o: { token: string; signal: AbortSignal },
  ): Promise<McpToolResult> {
    const a = this.tokens.get(o.token);
    if (!a) return { content: [{ type: 'text', text: 'This terminal is not part of a workflow run.' }], isError: true };
    return runWorkflowTool(
      {
        assignment: async (runId, key) => {
          const run = this.runs.get(runId);
          if (!run) return 'The run no longer exists.';
          return readFile(join(this.rootOf(run), ...nodeRelDir(runId, key).split('/'), 'assignment.md'), 'utf8').catch(
            () => this.writeAssignment(runId, key),
          );
        },
        submit: async (runId, key, submission) => {
          const r = await this.acceptSubmission(runId, key, submission, false);
          return r.error ? { error: r.error } : { reply: 'Accepted. You are done; do not continue working.' };
        },
        progress: (runId, key, message) => {
          const k = `${runId}/${key}`;
          if (this.now() - (this.lastProgress.get(k) ?? 0) < PROGRESS_INTERVAL_MS) return;
          this.lastProgress.set(k, this.now());
          this.dispatch(runId, { type: 'progress', key, message });
        },
        ask: async (runId, key, question, waitMs, signal) => {
          const questionId = `q-${randomBytes(4).toString('hex')}`;
          const result = this.dispatch(runId, { type: 'ask', key, questionId, question });
          if (result.error) return { error: result.error };
          if (waitMs <= 0) return { questionId };
          const answer = await new Promise<string | null>((done) => {
            const finish = (value: string | null) => {
              clearTimeout(timer);
              signal.removeEventListener('abort', onAbort);
              this.waiters.delete(questionId);
              done(value);
            };
            const onAbort = () => finish(null);
            const timer = setTimeout(onAbort, waitMs);
            this.waiters.set(questionId, { runId, resolve: finish });
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
          return answer === null ? { questionId } : { questionId, answer };
        },
      },
      name,
      args,
      { runId: a.runId, key: a.key },
      o.signal,
    );
  }

  // ── changes (the drawer's diff view) ──────────────────────────────────────────────────────────────────────

  async fileDiff(
    runId: string,
    key: string,
    port: string,
    path: string,
  ): Promise<{ original: string; modified: string; binary: boolean }> {
    const found = this.exec(runId, key);
    const cs = found?.x.outputs[port]?.changeset ?? found?.x.inputs[port]?.[0]?.changeset;
    if (!found || !cs) throw new OxyError('NOT_FOUND', 'No changes for this port.');
    const file = cs.files.find((f) => f.path === path);
    if (!file) throw new OxyError('NOT_FOUND', 'The file is not part of these changes.');
    const root = this.rootOf(found.run);
    const read = (tree: string, p: string) =>
      this.deps
        .workspace('workflow:fileInTree', { gitPath: this.gitPath(), cwd: root, tree, path: p, maxBytes: 2_000_000 })
        .catch(() => null);
    const [a, b] = await Promise.all([
      file.status.startsWith('A') ? null : read(cs.baseTree, file.oldPath ?? file.path),
      file.status.startsWith('D') ? null : read(cs.tree, file.path),
    ]);
    const nul = String.fromCharCode(0);
    const binary = !!a?.includes(nul) || !!b?.includes(nul);
    return binary ? { original: '', modified: '', binary } : { original: a ?? '', modified: b ?? '', binary };
  }

  /** Where a run keeps its files in the project (for "Reveal"). */
  runFolder(runId: string): string | null {
    const run = this.runs.get(runId);
    if (!run || run.filesRemoved) return null;
    const root = run.workspace?.path ?? this.deps.projects.get(run.projectId)?.rootPath;
    return root ? join(root, ...runRelDir(runId).split('/')) : null;
  }

  /** Test hook: the run's live terminals by key. */
  terminalOf(runId: string, key: string): string | undefined {
    return this.liveOf(runId, key)?.terminalId ?? this.runs.get(runId)?.executions[key]?.agent?.terminalId;
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const t of this.publishTimers.values()) clearTimeout(t);
    this.disposables.dispose();
    this.changeEmitter.dispose();
    this.removeEmitter.dispose();
  }
}

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────────────

/** The part of the scratchpad under a heading (to the next heading of the same or a higher level). */
export function scratchpadSection(text: string, heading: string): string {
  const lines = text.split(/\r?\n/);
  const want = heading
    .replace(/^#+\s*/, '')
    .trim()
    .toLowerCase();
  const start = lines.findIndex(
    (l) =>
      /^#{1,6}\s/.test(l) &&
      l
        .replace(/^#+\s*/, '')
        .trim()
        .toLowerCase() === want,
  );
  if (start < 0) return '';
  const level = /^#+/.exec(lines[start]!)![0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]!);
    if (m && m[1]!.length <= level) {
      end = i;
      break;
    }
  }
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

const insideRoot = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

async function readProjectFile(root: string, path: string): Promise<string> {
  const realRoot = await realpath(root);
  const full = await realpath(resolve(realRoot, path)).catch(() => {
    throw new Error(`${path} does not exist.`);
  });
  if (!insideRoot(realRoot, full)) throw new Error(`${path} is outside the project.`);
  const s = await stat(full);
  if (!s.isFile()) throw new Error(`${path} is not a file.`);
  if (s.size > MAX_DOCUMENT_BYTES) throw new Error(`${path} is larger than ${MAX_DOCUMENT_BYTES / 1000} KB.`);
  return readFile(full, 'utf8');
}

const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'document';

/**
 * Writes a document into the project (`Save to file`). The path must stay inside the project: every folder on the
 * way is checked after links are followed, Git's and Oxytocin's own folders are refused, and the file itself is
 * never a link. Without `overwrite`, an existing file gets a `-2`, `-3`… name (created exclusively, no race).
 */
export async function saveDocument(
  root: string,
  o: { template: string; content: string; workflow: string; overwrite: boolean; now: number },
): Promise<string> {
  const date = new Date(o.now).toISOString().slice(0, 10);
  const title = /^#\s+(.+)$/m.exec(o.content)?.[1] ?? o.workflow;
  const rel = o.template
    .replace(/\{\{\s*workflow\s*\}\}/g, slugOf(o.workflow))
    .replace(/\{\{\s*date\s*\}\}/g, date)
    .replace(/\{\{\s*slug\s*\}\}/g, slugOf(title))
    .replace(/\\/g, '/')
    .trim();
  const segments = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (!rel || isAbsolute(rel) || /^[a-z]:/i.test(rel) || segments.length === 0 || segments.includes('..'))
    throw new Error(`"${rel}" is not a path inside the project.`);
  if (segments.some((s) => s.toLowerCase() === '.git' || s.toLowerCase() === '.oxy'))
    throw new Error(`"${rel}" is inside Git's or Oxytocin's own folder.`);
  const realRoot = await realpath(root);
  const name = segments.pop()!;
  const dir = await safeDir(realRoot, segments).catch((e: unknown) => {
    throw new Error(`"${rel}" leads outside the project (${e instanceof Error ? e.message : String(e)}).`);
  });
  const { name: base, ext } = parse(name);
  const body = o.content.endsWith('\n') ? o.content : `${o.content}\n`;
  for (let i = 1; ; i++) {
    const target = join(dir, i === 1 ? name : `${base}-${i}${ext}`);
    const existing = await lstat(target).catch(() => undefined);
    if (existing?.isSymbolicLink() || (existing && !existing.isFile()))
      throw new Error(`"${relative(realRoot, target)}" is not a regular file.`);
    if (existing && o.overwrite) {
      await writeFile(target, body);
      return relative(realRoot, target).replace(/\\/g, '/');
    }
    if (existing) continue;
    const created = await writeFile(target, body, { flag: 'wx' }).then(
      () => true,
      (e: unknown) => {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      },
    );
    if (created) return relative(realRoot, target).replace(/\\/g, '/');
  }
}
