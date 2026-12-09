import { createHash, randomBytes } from 'node:crypto';
import {
  MCP_DEFAULT_PORT,
  MCP_DEFAULT_TIMEOUT_MS,
  MCP_SERVER_NAME,
  type McpCallContext,
  type McpCallLogEntry,
  type McpCallOutcome,
  type McpCliResult,
  type McpPolicy,
  type McpState,
  type McpToolResult,
  normalizeToolResult,
  toolError,
} from '@shared/domain/mcp';
import type { Settings } from '@shared/domain/settings';
import type { Logger } from '@shared/logging/logger';
import { type Disposable, DisposableStore } from '@shared/utils/disposable';
import { Emitter } from '@shared/utils/emitter';
import { type CallerDeps, resolveCaller, resolveCodeMapCaller, type ResolvedCaller } from './caller-context';
import { buildCodeMapTools, CodeMapToolInputError, isCodeMapTool } from './code-map-tools';
import { CodeMapUsage, type CodeMapAnswerReport, type CodeMapSessionUsage } from './code-map-usage';
import type { CodeMapUsageRange, CodeMapUsageResult } from '@shared/domain/code-map-usage';
import { buildLearningTools, isLearningTool } from './code-map-learning-tools';
import type { CodeMapService } from '../code-map/code-map-service';
import { codeMapMcpInstructions } from '@shared/domain/code-map';
import {
  addCommandLine,
  type ConnectResult,
  connectClaude,
  disconnectClaude,
  isConnectedToClaude,
  mcpConfigJson,
  mcpUrl,
  type RunCli,
} from './client-registration';
import {
  type CodexConfigFs,
  codexConfigPath,
  codexServerToml,
  connectCodex,
  disconnectCodex,
  isConnectedToCodex,
} from './codex-registration';
import { buildCoreTools, type CoreTool, type CoreToolsDeps } from './core-tools';
import type { ResourceTool, ResourceToolNeed } from './resource-tools';
import { type ListedTool, McpHttpServer, type ToolCall } from './http-server';
import { ENSEMBLE_MCP_PATH } from '@shared/ensemble/clis';
import type { McpToolDefinition } from '@shared/domain/mcp';
import { McpToolRegistry, type PluginToolSource, type RegistryEntry } from './tool-registry';

const LOG_LIMIT = 200;
const NOTIFY_DEBOUNCE_MS = 200;
const STATE_DEBOUNCE_MS = 100;
const isMapRequest = (name: string) => isCodeMapTool(name) || isLearningTool(name);

export interface AskPolicyRequest {
  toolTitle: string;
  toolName: string;
  source: string;
  caller: string | undefined;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

/**
 * Ensemble's endpoint (`/mcp/ensemble`): only its agents connect, each with its role token as the bearer token; only
 * the `oxy_ensemble_*` tools are listed there. The main endpoint and its tool list are unchanged.
 */
export interface EnsembleMcp {
  /** The call log label of the agent a role token belongs to (null: not a live Ensemble agent). */
  describe(token: string): {
    label: string;
    projectId?: string;
    terminalId?: string;
    checkoutId?: string;
    roleId?: string;
    taskId?: string;
  } | null;
  tools(): McpToolDefinition[];
  call(
    name: string,
    args: Record<string, unknown>,
    o: { token: string; signal: AbortSignal; sessionId: string },
  ): Promise<McpToolResult | string>;
  instructions(token: string | undefined): string;
}

/** The Workflows endpoint (`/mcp/workflows`): one token per running agent node. */
export interface WorkflowsMcp {
  describe(token: string): { label: string; projectId?: string; terminalId?: string } | null;
  tools(): McpToolDefinition[];
  callTool(
    name: string,
    args: Record<string, unknown>,
    o: { token: string; signal: AbortSignal },
  ): Promise<McpToolResult>;
  instructions(): string;
}

export const WORKFLOWS_MCP_PATH = '/mcp/workflows';

/** The user's answer to a tool with the `ask` policy (null: no answer in time, or the window is gone). */
export type AskPolicyAnswer = 'once' | 'always' | 'deny' | null;

export interface McpHubDeps {
  settings(): Settings;
  onDidChangeSettings(listener: (settings: Settings) => void): Disposable;
  updateSettings(patch: Record<string, unknown>): Promise<unknown>;
  /** The server's token, kept in userData (never logged). */
  tokenStore: { get(): string | undefined; set(token: string): Promise<void> };
  appVersion: string;
  core: Omit<CoreToolsDeps, 'tools'>;
  caller: CallerDeps;
  /** A terminal's title and project name for the call log. */
  describeTerminal(id: string): string | undefined;
  plugins: {
    /** Plugins that declare `contributes.mcp`. */
    sources(): PluginToolSource[];
    onDidChange(listener: () => void): Disposable;
    /** Runs a plugin tool in its Plugin Host (activating the plugin first). */
    call(o: {
      pluginId: string;
      name: string;
      args: Record<string, unknown>;
      context: McpCallContext;
      timeoutMs: number;
      signal: AbortSignal;
    }): Promise<McpToolResult>;
    /** Shows a visible problem for plugins that lost their tool prefix to another plugin. */
    setProblems(problems: Map<string, string>): void;
  };
  askPolicy(request: AskPolicyRequest): Promise<AskPolicyAnswer>;
  cli: RunCli;
  /** Codex CLI's home folder (`$CODEX_HOME`, else `~/.codex`) and how its `config.toml` is read and written. */
  codex: { home(): string; platform: NodeJS.Platform; fs: CodexConfigFs };
  logger: Logger;
  /** Project resources: their tools are listed only while a project has such a resource. */
  resources?: {
    tools: ResourceTool[];
    /** Which kinds of exposed resources exist in any project. */
    kinds(): ReadonlySet<string>;
    onDidChange(listener: () => void): Disposable;
    /** What an agent in this project should know about its resources ('' when there are none). */
    brief(projectId: string): string;
  };
  codeMap?: {
    service: Pick<CodeMapService, 'query'>;
    learningService?: Pick<CodeMapService, 'learningTool' | 'revokeLearningActor'>;
    /** Whether Review memory is on in this project (any project when omitted). */
    memoryEnabled?(projectId?: string): boolean;
    enabled(projectId?: string): boolean;
    onDidChange(listener: () => void): Disposable;
  };
}

const NEEDS_REASON: Record<ResourceToolNeed, string> = {
  any: 'Offered when a project has resources for agents (Project settings → Databases, APIs, Links & logs).',
  database: 'Offered when a project has a database for agents (Project settings → Databases).',
  sql: 'Offered when a project has an SQL database for agents (Project settings → Databases).',
  mongodb: 'Offered when a project has a MongoDB database for agents (Project settings → Databases).',
  redis: 'Offered when a project has a Redis database for agents (Project settings → Databases).',
  api: 'Offered when a project has an API for agents (Project settings → APIs).',
  log: 'Offered when a project has a log file for agents (Project settings → Links & logs).',
};

const INSTRUCTIONS =
  'Oxytocin is the desktop app the user runs you in: it manages their projects, terminals (shells, dev servers, other agents), git changes and plugins. Use these tools to see what runs in the other terminals, to show the user a file, to notify or ask them. Tools that take `cwd` choose the Oxytocin project that contains it; pass your working directory. Plugins add tools while you work; `oxy_capabilities` lists the current ones.';

/**
 * Oxytocin's MCP server: one local server (`oxytocin`) with core tools and the tools plugins contribute. Agents learn
 * about added or removed tools through `notifications/tools/list_changed`.
 */
export class McpHub implements Disposable {
  private readonly store = new DisposableStore();
  readonly registry = new McpToolRegistry();
  private readonly server: McpHttpServer;
  private readonly coreTools: Map<string, CoreTool>;
  private readonly logDetails = new Map<string, (args: Record<string, unknown>) => string | undefined>();
  private readonly log: McpCallLogEntry[] = [];
  /** Code Map use per MCP session: counts only, in memory. */
  private readonly usage = new CodeMapUsage();
  private logId = 0;
  private claudeConnected: boolean | null = null;
  private codexConnected: boolean | null = null;
  /** The port the running server was started for (the setting; 0 picks a free port in tests). */
  private startedFor: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;
  private lastListedKey: string;
  private lastProblems = '';
  private readonly stateEmitter = new Emitter<McpState>();
  /** Status, tools or the call log changed (debounced). */
  readonly onDidChangeState = this.stateEmitter.event;
  private disposed = false;

  constructor(private readonly deps: McpHubDeps) {
    this.server = new McpHttpServer(
      {
        info: (terminalHeader) => ({
          name: MCP_SERVER_NAME,
          version: deps.appVersion,
          instructions: this.instructions(terminalHeader),
        }),
        listTools: () => this.listTools(),
        hasTool: (name) => this.registry.resolve(name) !== undefined,
        callTool: (name, args, call) => this.callTool(name, args, call),
      },
      () => this.token(),
    );
    const resourceTools = deps.resources?.tools ?? [];
    const core: CoreTool[] = [
      ...buildCoreTools({ ...deps.core, tools: () => this.registry.all() }),
      ...resourceTools,
      ...(deps.codeMap ? buildCodeMapTools(deps.codeMap.service) : []),
      ...(deps.codeMap?.learningService ? buildLearningTools(deps.codeMap.learningService) : []),
    ];
    this.coreTools = new Map(core.map((t) => [t.definition.name, t]));
    for (const t of resourceTools) this.logDetails.set(t.definition.name, (args) => t.logDetail(args));
    const defaults: Record<string, McpPolicy> = {};
    for (const t of core) if (t.defaultPolicy) defaults[t.definition.name] = t.defaultPolicy;
    this.registry.setCore(
      core.map((t) => t.definition),
      defaults,
    );
    this.applyToolSettings(deps.settings());
    this.applyResourceKinds();
    if (deps.resources) this.store.add(deps.resources.onDidChange(() => this.applyResourceKinds()));
    if (deps.codeMap) this.store.add(deps.codeMap.onDidChange(() => this.applyResourceKinds()));
    this.registry.setPlugins(deps.plugins.sources());
    this.lastListedKey = this.registry.listedKey();
    this.store.add(this.registry.onDidChange(() => this.onRegistryChange()));
    this.store.add(this.server.onDidChangeSessions(() => this.scheduleState()));
    this.store.add(deps.plugins.onDidChange(() => this.registry.setPlugins(deps.plugins.sources())));
    let serverKey = this.serverKey(deps.settings());
    this.store.add(
      deps.onDidChangeSettings((s) => {
        this.applyToolSettings(s);
        const key = this.serverKey(s);
        if (key !== serverKey) {
          serverKey = key;
          void this.apply();
        }
      }),
    );
  }

  // ── lifecycle ──

  start(): Promise<void> {
    return this.apply();
  }

  private serverKey(s: Settings): string {
    return JSON.stringify([s['mcp.enabled'], s['mcp.port']]);
  }

  private port(): number {
    return this.deps.settings()['mcp.port'] ?? MCP_DEFAULT_PORT;
  }

  /** Starts, moves or stops the server per the settings; serialized (quick toggles must not overlap). */
  private apply(): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (this.disposed) return;
      if (!this.deps.settings()['mcp.enabled']) {
        await this.server.stop();
        this.startedFor = null;
        this.server.error = null;
      } else if (this.server.port === null || this.startedFor !== this.port()) {
        this.token();
        this.startedFor = this.port();
        await this.server.start(this.port()).catch((e: unknown) => {
          this.deps.logger.warn(`The MCP server could not start: ${this.server.error ?? String(e)}`);
        });
        if (this.server.port !== null) this.deps.logger.info(`MCP server listening on ${mcpUrl(this.server.port)}`);
      }
      this.scheduleState();
    });
    return this.queue;
  }

  async stop(): Promise<void> {
    await this.queue;
    this.startedFor = null;
    await this.server.stop();
  }

  // ── token ──

  private token(): string {
    let token = this.deps.tokenStore.get();
    if (!token) {
      token = randomBytes(24).toString('base64url');
      void this.deps.tokenStore
        .set(token)
        .catch((e: unknown) => this.deps.logger.warn('Saving the MCP token failed', e));
    }
    return token;
  }

  /**
   * A new token: connected clients must be registered again (done for Claude Code and Codex when they were
   * connected). The result tells what failed (null: neither was connected).
   */
  async resetToken(): Promise<ConnectResult | null> {
    const codex = this.codexConnected === true;
    await this.deps.tokenStore.set(randomBytes(24).toString('base64url'));
    // Sessions opened with the old token end; their next request fails with 401.
    await this.server.stop();
    await this.apply();
    const claude = this.claudeConnected === true ? await this.connectClaude() : null;
    const codexResult = codex ? await this.connectCodex() : null;
    this.scheduleState();
    if (!claude && !codexResult) return null;
    const failed = [
      ...(claude && !claude.ok ? [`Claude Code: ${claude.output}`] : []),
      ...(codexResult && !codexResult.ok ? [`Codex: ${codexResult.output}`] : []),
    ];
    return failed.length
      ? { ok: false, output: failed.join('\n'), migrated: claude?.migrated ?? false }
      : {
          ok: true,
          output: [claude?.output, codexResult?.output].filter(Boolean).join('\n'),
          migrated: claude?.migrated ?? false,
        };
  }

  // ── tools ──

  private applyToolSettings(s: Settings): void {
    this.registry.setSettings({ disabled: s['mcp.tools.disabled'], policies: s['mcp.tools.policy'] });
  }

  /** Resource tools are listed only while a project has what they need (keeps everyone else's tool list short). */
  private applyResourceKinds(): void {
    const r = this.deps.resources;
    const kinds = r?.kinds() ?? new Set<string>();
    const has = (need: ResourceToolNeed) =>
      need === 'database' ? kinds.has('sql') || kinds.has('mongodb') || kinds.has('redis') : kinds.has(need);
    const hidden = new Map<string, string>();
    for (const t of r?.tools ?? []) if (!has(t.needs)) hidden.set(t.definition.name, NEEDS_REASON[t.needs]);
    if (this.deps.codeMap && !this.deps.codeMap.enabled())
      for (const name of this.coreTools.keys())
        if (isMapRequest(name)) hidden.set(name, 'Enable Code Map in a project to offer this tool.');
    // Agents get one locating tool (oxy_find_code) and no status tool: the status is in the app, and a second tool that
    // returns the same pointers costs turns. oxy_task_context joins them once reviewed learnings can be added.
    if (this.deps.codeMap)
      hidden.set('oxy_code_map_status', 'Code Map status is shown in the app; agents do not need it.');
    if (this.deps.codeMap?.memoryEnabled && !this.deps.codeMap.memoryEnabled())
      for (const name of ['oxy_task_context', 'oxy_propose_learning', 'oxy_learning_feedback'])
        hidden.set(name, 'Enable Review memory in a Code Map project to offer this tool.');
    this.registry.setCoreHidden(hidden);
  }

  private listTools(): ListedTool[] {
    return this.registry.listed().map((e) => ({
      name: e.name,
      ...(e.definition.title ? { title: e.definition.title } : {}),
      description: e.definition.description,
      inputSchema: e.definition.inputSchema,
      ...(e.definition.annotations ? { annotations: e.definition.annotations } : {}),
    }));
  }

  private instructions(terminalHeader?: string): string {
    const plugins = new Map<string, number>();
    for (const e of this.registry.listed())
      if (e.source.kind === 'plugin') plugins.set(e.source.pluginName, (plugins.get(e.source.pluginName) ?? 0) + 1);
    const parts = [INSTRUCTIONS];
    const terminal = terminalHeader ? this.deps.caller.terminal(terminalHeader.trim()) : undefined;
    if (terminal && this.deps.codeMap?.enabled(terminal.projectId))
      parts.push(codeMapMcpInstructions(this.deps.codeMap.memoryEnabled?.(terminal.projectId) ?? false));
    if (plugins.size) {
      const lines = [...plugins].map(([name, n]) => `- ${name}: ${n} tool${n === 1 ? '' : 's'}`);
      parts.push(`Plugins with tools now:\n${lines.join('\n')}`);
    }
    const resources = this.deps.resources;
    if (resources && this.registry.resolve('oxy_project_resources')) {
      // The terminal the agent runs in names its project: tell it about that project's databases and APIs.
      const terminal = terminalHeader ? this.deps.caller.terminal(terminalHeader.trim()) : undefined;
      const brief = terminal ? resources.brief(terminal.projectId) : '';
      parts.push(
        brief ||
          "Projects in Oxytocin can have databases, HTTP APIs and log files for agents: call oxy_project_resources (with your cwd) to see those of your project, and use Oxytocin's tools for them instead of looking for credentials.",
      );
    }
    return parts.join('\n\n');
  }

  private onRegistryChange(): void {
    const problems = this.registry.problems();
    const problemsKey = JSON.stringify([...problems]);
    if (problemsKey !== this.lastProblems) {
      this.lastProblems = problemsKey;
      this.deps.plugins.setProblems(problems);
    }
    this.scheduleState();
    // A plugin reload removes and adds its tools: one notification, and none when nothing changed after all.
    clearTimeout(this.notifyTimer);
    this.notifyTimer = setTimeout(() => {
      const key = this.registry.listedKey();
      if (key === this.lastListedKey) return;
      this.lastListedKey = key;
      const clients = this.server.notifyToolsChanged();
      this.deps.logger.debug(`MCP tool list changed; notified ${clients} client(s)`);
    }, NOTIFY_DEBOUNCE_MS);
  }

  addDynamicTool(pluginId: string, definition: unknown): void {
    this.registry.addDynamic(pluginId, definition);
  }

  removeDynamicTool(pluginId: string, name: string): void {
    this.registry.removeDynamic(pluginId, name);
  }

  /** The Plugin Host of these plugins restarted: their runtime tools are gone (declared ones stay listed). */
  dropDynamicTools(pluginIds: Iterable<string>): void {
    this.registry.dropDynamic(pluginIds);
  }

  // ── Code Map accounting ──

  /** Code Map and learning tool use per MCP session, most recent first (counts only). */
  codeMapUsage(): CodeMapSessionUsage[] {
    return this.usage.snapshot();
  }

  /** What the terminals' agents used Code Map for in time ranges (the Usage Monitor's per-session figure). */
  codeMapUsageTotals(ranges: readonly CodeMapUsageRange[]): CodeMapUsageResult {
    return this.usage.totals(ranges);
  }

  // ── calls ──

  private sourceLabel(entry: RegistryEntry): string {
    return entry.source.kind === 'core' ? 'Oxytocin' : entry.source.pluginName;
  }

  private callerLabel(caller: ResolvedCaller): string | undefined {
    const terminal = caller.context.terminalId ? this.deps.describeTerminal(caller.context.terminalId) : undefined;
    return terminal ?? caller.label;
  }

  private record(entry: Omit<McpCallLogEntry, 'id'>): void {
    this.log.push({ ...entry, id: ++this.logId });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    this.scheduleState();
  }

  async callTool(name: string, args: Record<string, unknown>, call: ToolCall): Promise<McpToolResult> {
    if (!this.registry.resolve(name)) return toolError(`The tool ${name} is not available.`);
    const caller = await (isMapRequest(name) ? resolveCodeMapCaller : resolveCaller)(this.deps.caller, {
      ...(call.terminalHeader ? { terminalHeader: call.terminalHeader } : {}),
      args,
    });
    return this.callToolAs(name, args, call, caller);
  }

  /** Runs a listed tool for a resolved caller: the user's policy, the call log, the timeout. */
  private async callToolAs(
    name: string,
    args: Record<string, unknown>,
    call: ToolCall,
    caller: ResolvedCaller,
  ): Promise<McpToolResult> {
    const entry = this.registry.resolve(name);
    if (!entry) return toolError(`The tool ${name} is not available.`);
    const started = Date.now();
    const callerLabel = this.callerLabel(caller);
    let detail: string | undefined;
    let answer: CodeMapAnswerReport | undefined;
    try {
      detail = entry.source.kind === 'core' ? this.logDetails.get(name)?.(args) : undefined;
    } catch {
      detail = undefined;
    }
    const finish = (outcome: McpCallOutcome, result: McpToolResult, error?: string): McpToolResult => {
      this.record({
        at: started,
        tool: name,
        source: this.sourceLabel(entry),
        ...(callerLabel ? { caller: callerLabel } : {}),
        durationMs: Date.now() - started,
        outcome,
        ...(error ? { error: error.slice(0, 300) } : {}),
        ...(caller.context.projectId ? { projectId: caller.context.projectId } : {}),
        ...(detail ? { detail: detail.slice(0, 500) } : {}),
      });
      if (isMapRequest(name) && (outcome === 'ok' || outcome === 'error' || outcome === 'cancelled'))
        this.usage.record({
          sessionId: call.sessionId,
          terminalId: caller.context.terminalId,
          projectId: caller.context.projectId,
          tool: name,
          at: started,
          result,
          failed: outcome === 'error',
          report: answer,
        });
      return result;
    };
    const timeoutMs = entry.definition.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const abort = () => controller.abort();
    call.signal.addEventListener('abort', abort, { once: true });
    if (call.signal.aborted) abort();
    const timer = setTimeout(abort, timeoutMs);
    try {
      if (entry.policy === 'ask') {
        const answer = await this.deps.askPolicy({
          toolTitle: entry.definition.title ?? entry.name,
          toolName: entry.name,
          source: this.sourceLabel(entry),
          caller: callerLabel,
          args,
          signal: controller.signal,
        });
        if (answer === 'always') await this.setPolicy(entry.name, 'allow');
        if (answer !== 'once' && answer !== 'always') {
          const message =
            answer === 'deny'
              ? `The user did not allow ${name} this time.`
              : `${name} needs the user's permission, and nobody answered in time.`;
          return finish('denied', toolError(message), answer === 'deny' ? 'Denied by the user' : 'No answer');
        }
      }
      const run = this.run(entry, args, caller, call.sessionId, controller.signal, timeoutMs, call.principal, (r) => {
        answer = r;
      });
      const aborted = new Promise<'aborted'>((resolve) => {
        if (controller.signal.aborted) resolve('aborted');
        else controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
      const result = await Promise.race([run, aborted]);
      if (result === 'aborted') {
        run.catch(() => undefined);
        if (call.signal.aborted) return finish('cancelled', toolError('Cancelled.'), 'Cancelled by the agent');
        const message = `${name} did not finish within ${Math.round(timeoutMs / 1000)} s.`;
        return finish('error', toolError(message), message);
      }
      const normalized = normalizeToolResult(result);
      const text = normalized.isError
        ? normalized.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text
        : undefined;
      return finish(normalized.isError ? 'error' : 'ok', normalized, text);
    } catch (e) {
      const message =
        isMapRequest(name) && !(e instanceof CodeMapToolInputError)
          ? 'Code Map request failed or access was revoked. Check selectors, project settings and indexing status.'
          : e instanceof Error
            ? e.message
            : String(e);
      return finish('error', toolError(message), message);
    } finally {
      clearTimeout(timer);
      call.signal.removeEventListener('abort', abort);
    }
  }

  private async run(
    entry: RegistryEntry,
    args: Record<string, unknown>,
    caller: ResolvedCaller,
    sessionId: string,
    signal: AbortSignal,
    timeoutMs: number,
    principal?: string,
    report?: (answer: CodeMapAnswerReport) => void,
  ): Promise<McpToolResult | string> {
    if (entry.source.kind === 'core') {
      const tool = this.coreTools.get(entry.name);
      if (!tool) throw new Error(`The tool ${entry.name} is not available.`);
      let learningActor;
      if (isLearningTool(entry.name)) {
        if (principal) {
          const who = this.ensemble?.describe(principal);
          if (
            !who?.checkoutId ||
            who.projectId !== caller.context.projectId ||
            who.checkoutId !== (caller.context.checkoutId ?? caller.context.projectId)
          )
            throw new Error('Learning role access revoked');
          learningActor = {
            principal: createHash('sha256').update(principal).digest('hex'),
            role: who.roleId ?? 'ensemble',
            ...(who.taskId ? { task: who.taskId } : {}),
          };
        } else learningActor = { principal: 'hub', role: 'hub' };
      }
      return tool.run({
        args,
        caller,
        sessionId,
        signal,
        ...(learningActor ? { learningActor } : {}),
        ...(report ? { report } : {}),
      });
    }
    return this.deps.plugins.call({
      pluginId: entry.source.pluginId,
      name: entry.name,
      args,
      context: caller.context,
      timeoutMs,
      signal,
    });
  }

  // ── Ensemble endpoint ──

  private ensemble: EnsembleMcp | undefined;

  /** Serves Ensemble's tools on `/mcp/ensemble`. */
  setEnsemble(ensemble: EnsembleMcp): void {
    this.ensemble = ensemble;
    // Ensemble agents also get the project resource bridge (databases, APIs, logs): an API researcher calls the
    // project's APIs through it. Only the tools the main endpoint lists (resources exist, not turned off).
    const listed = () => [...ensemble.tools(), ...this.ensembleBridgeTools()];
    this.server.addEndpoint({
      path: ENSEMBLE_MCP_PATH,
      authorize: (bearer) => ensemble.describe(bearer) !== null,
      handler: {
        info: (_terminal, principal) => ({
          name: 'oxytocin-ensemble',
          version: this.deps.appVersion,
          instructions: [
            ensemble.instructions(principal),
            ...(principal && this.deps.codeMap?.enabled(ensemble.describe(principal)?.projectId)
              ? [
                  codeMapMcpInstructions(
                    this.deps.codeMap.memoryEnabled?.(ensemble.describe(principal)?.projectId) ?? false,
                  ),
                ]
              : []),
          ].join('\n\n'),
        }),
        listTools: () =>
          listed().map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        hasTool: (name) => listed().some((t) => t.name === name),
        callTool: (name, args, call) => this.callEnsemble(name, args, call),
      },
    });
  }

  private ensembleBridgeTools(): McpToolDefinition[] {
    const names = new Set((this.deps.resources?.tools ?? []).map((t) => t.definition.name));
    for (const name of this.coreTools.keys()) if (isMapRequest(name)) names.add(name);
    return this.registry
      .listed()
      .filter((e) => names.has(e.name))
      .map((e) => {
        // The project is the task's: no `cwd`/`project` arguments.
        const schema = e.definition.inputSchema as { properties?: Record<string, unknown> };
        const properties = { ...(schema.properties ?? {}) };
        delete properties['cwd'];
        delete properties['project'];
        return { ...e.definition, inputSchema: { ...e.definition.inputSchema, properties } };
      });
  }

  /** The Ensemble endpoint's URL while the server runs. */
  ensembleUrl(): string | null {
    return this.server.port === null ? null : `http://127.0.0.1:${this.server.port}${ENSEMBLE_MCP_PATH}`;
  }

  /** Whether the server runs (Ensemble checks). */
  serverStatus(): { enabled: boolean; running: boolean; error: string | null } {
    return {
      enabled: this.deps.settings()['mcp.enabled'],
      running: this.server.port !== null,
      error: this.server.error,
    };
  }

  /** A role token was revoked: its open sessions end. */
  endEnsembleSessions(token: string): void {
    this.server.endSessionsOf(token);
    this.deps.codeMap?.learningService?.revokeLearningActor(createHash('sha256').update(token).digest('hex'));
  }

  private async callEnsemble(name: string, args: Record<string, unknown>, call: ToolCall): Promise<McpToolResult> {
    const ensemble = this.ensemble;
    const token = call.principal ?? '';
    const who = ensemble?.describe(token) ?? null;
    if (who && this.ensembleBridgeTools().some((t) => t.name === name)) {
      if (isMapRequest(name) && !who.checkoutId) return toolError('This role has no registered Code Map checkout.');
      const { cwd: _cwd, project: _project, ...rest } = args;
      return this.callToolAs(name, rest, call, {
        context: {
          ...(who.projectId ? { projectId: who.projectId } : {}),
          ...(who.terminalId ? { terminalId: who.terminalId } : {}),
          ...(isMapRequest(name) && who.checkoutId ? { checkoutId: who.checkoutId } : {}),
        },
        label: who.label,
      });
    }
    const definition = ensemble?.tools().find((t) => t.name === name);
    if (!ensemble || !who || !definition) {
      this.recordEndpointCall('Ensemble', name, who, Date.now(), 'error', 'Not an Ensemble agent');
      return toolError('This terminal is not part of an Ensemble task.');
    }
    return this.runEndpointTool('Ensemble', name, who, definition, call, (signal) =>
      ensemble.call(name, args, { token, signal, sessionId: call.sessionId }),
    );
  }

  private recordEndpointCall(
    source: string,
    name: string,
    who: { label: string; projectId?: string } | null,
    started: number,
    outcome: McpCallOutcome,
    error?: string,
  ): void {
    this.record({
      at: started,
      tool: name,
      source,
      ...(who ? { caller: who.label } : {}),
      durationMs: Date.now() - started,
      outcome,
      ...(error ? { error: error.slice(0, 300) } : {}),
      ...(who?.projectId ? { projectId: who.projectId } : {}),
    });
  }

  /** A tool of a feature endpoint (Ensemble, Workflows): timeout, cancellation and the call log. */
  private async runEndpointTool(
    source: string,
    name: string,
    who: { label: string; projectId?: string },
    definition: McpToolDefinition,
    call: ToolCall,
    invoke: (signal: AbortSignal) => Promise<McpToolResult | string>,
  ): Promise<McpToolResult> {
    const started = Date.now();
    const finish = (outcome: McpCallOutcome, result: McpToolResult, error?: string): McpToolResult => {
      this.recordEndpointCall(source, name, who, started, outcome, error);
      return result;
    };
    const timeoutMs = definition.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const abort = () => controller.abort();
    call.signal.addEventListener('abort', abort, { once: true });
    if (call.signal.aborted) abort();
    const timer = setTimeout(abort, timeoutMs);
    try {
      const run = invoke(controller.signal);
      const aborted = new Promise<'aborted'>((resolve) => {
        if (controller.signal.aborted) resolve('aborted');
        else controller.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
      const result = await Promise.race([run, aborted]);
      if (result === 'aborted') {
        run.catch(() => undefined);
        if (call.signal.aborted) return finish('cancelled', toolError('Cancelled.'), 'Cancelled by the agent');
        return finish('error', toolError(`${name} did not finish in time.`), 'Timeout');
      }
      const normalized = normalizeToolResult(result);
      const text = normalized.isError
        ? normalized.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text
        : undefined;
      return finish(normalized.isError ? 'error' : 'ok', normalized, text);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return finish('error', toolError(message), message);
    } finally {
      clearTimeout(timer);
      call.signal.removeEventListener('abort', abort);
    }
  }

  // ── Workflows (`/mcp/workflows`) ───────────────────────────────────────────────────────────────────────────

  private workflows: WorkflowsMcp | undefined;

  /** Serves the Workflows tools on `/mcp/workflows`: only workflow agents connect, each with its own token. */
  setWorkflows(workflows: WorkflowsMcp): void {
    this.workflows = workflows;
    this.server.addEndpoint({
      path: WORKFLOWS_MCP_PATH,
      authorize: (bearer) => workflows.describe(bearer) !== null,
      handler: {
        info: () => ({
          name: 'oxytocin-workflow',
          version: this.deps.appVersion,
          instructions: workflows.instructions(),
        }),
        listTools: () =>
          workflows.tools().map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        hasTool: (name) => workflows.tools().some((t) => t.name === name),
        callTool: (name, args, call) => this.callWorkflows(name, args, call),
      },
    });
  }

  /** The Workflows endpoint's URL while the server runs. */
  workflowsUrl(): string | null {
    return this.server.port === null ? null : `http://127.0.0.1:${this.server.port}${WORKFLOWS_MCP_PATH}`;
  }

  /** A workflow agent's token was revoked: its open sessions end. */
  endWorkflowSessions(token: string): void {
    this.server.endSessionsOf(token);
  }

  private async callWorkflows(name: string, args: Record<string, unknown>, call: ToolCall): Promise<McpToolResult> {
    const workflows = this.workflows;
    const token = call.principal ?? '';
    const who = workflows?.describe(token) ?? null;
    const definition = workflows?.tools().find((t) => t.name === name);
    if (!workflows || !who || !definition) {
      this.recordEndpointCall('Workflows', name, who, Date.now(), 'error', 'Not a workflow agent');
      return toolError('This terminal is not part of a workflow run.');
    }
    return this.runEndpointTool('Workflows', name, who, definition, call, (signal) =>
      workflows.callTool(name, args, { token, signal }),
    );
  }

  // ── settings UI ──

  async setPolicy(name: string, policy: McpPolicy | null): Promise<void> {
    const current = { ...this.deps.settings()['mcp.tools.policy'] };
    if (policy === null) delete current[name];
    else current[name] = policy;
    await this.deps.updateSettings({ 'mcp.tools.policy': current });
  }

  state(): McpState {
    const port = this.server.port;
    return {
      status: {
        enabled: this.deps.settings()['mcp.enabled'],
        port,
        url: mcpUrl(port ?? this.port()),
        error: this.server.error,
        sessions: this.server.sessionCount,
        claudeConnected: this.claudeConnected,
        codexConnected: this.codexConnected,
        calls: this.server.calls,
      },
      tools: this.registry.all(),
      log: [...this.log].reverse(),
    };
  }

  private scheduleState(): void {
    if (this.stateTimer || this.disposed) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      if (!this.disposed) this.stateEmitter.fire(this.state());
    }, STATE_DEBOUNCE_MS);
  }

  clearLog(): void {
    this.log.length = 0;
    this.scheduleState();
  }

  // ── clients ──

  async checkClaude(): Promise<boolean | null> {
    this.claudeConnected = await isConnectedToClaude(this.deps.cli, this.server.port ?? this.port());
    this.scheduleState();
    return this.claudeConnected;
  }

  async connectClaude(): Promise<ConnectResult> {
    await this.queue;
    const port = this.server.port;
    if (port === null)
      return {
        ok: false,
        output: this.server.error ?? 'The MCP server is turned off ("mcp.enabled" in Settings).',
        migrated: false,
      };
    const result = await connectClaude(this.deps.cli, port, this.token());
    if (result.ok) this.claudeConnected = true;
    if (result.migrated) this.deps.logger.info('Removed the old "oxytocin-runner" MCP server from Claude Code');
    this.scheduleState();
    return result;
  }

  async disconnectClaude(): Promise<McpCliResult> {
    const result = await disconnectClaude(this.deps.cli);
    if (result.ok) this.claudeConnected = false;
    this.scheduleState();
    return result;
  }

  private codexConfig(): { home: string; path: string } {
    const home = this.deps.codex.home();
    return { home, path: codexConfigPath(home, this.deps.codex.platform) };
  }

  async checkCodex(): Promise<boolean | null> {
    const { home, path } = this.codexConfig();
    this.codexConnected = await isConnectedToCodex(
      this.deps.codex.fs,
      home,
      path,
      this.server.port ?? this.port(),
      this.token(),
    );
    this.scheduleState();
    return this.codexConnected;
  }

  /** Adds (or updates) the `oxytocin` server in Codex's `config.toml`. */
  async connectCodex(): Promise<McpCliResult> {
    await this.queue;
    const port = this.server.port;
    if (port === null)
      return { ok: false, output: this.server.error ?? 'The MCP server is turned off ("mcp.enabled" in Settings).' };
    const result = await connectCodex(this.deps.codex.fs, this.codexConfig().path, port, this.token());
    if (result.ok) this.codexConnected = true;
    else this.deps.logger.warn(`Connecting Codex failed: ${result.output}`);
    this.scheduleState();
    return result;
  }

  async disconnectCodex(): Promise<McpCliResult> {
    const result = await disconnectCodex(this.deps.codex.fs, this.codexConfig().path, this.server.port ?? this.port());
    if (result.ok) this.codexConnected = false;
    this.scheduleState();
    return result;
  }

  /**
   * The Claude Code command line, the `mcpServers` JSON for other clients and the table for Codex's `config.toml`
   * (all with the token).
   */
  clientConfig(): { command: string; json: string; codex: string; codexConfigPath: string } {
    const port = this.server.port ?? this.port();
    return {
      command: addCommandLine(port, this.token()),
      json: mcpConfigJson(port, this.token()),
      codex: codexServerToml(port, this.token()),
      codexConfigPath: this.codexConfig().path,
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.notifyTimer);
    clearTimeout(this.stateTimer);
    this.store.dispose();
    this.registry.dispose();
    this.stateEmitter.dispose();
    void this.server.dispose();
  }
}
