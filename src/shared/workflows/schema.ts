import { z } from 'zod';
import { EnsembleCliSchema, FindingSchema, PermissionModeSchema, RoleColorSchema } from '../domain/ensemble';
import { PORT_TYPES } from './types';

/**
 * Workflows: data model (design.md §4). Everything read back from disk is tolerant (`looseObject`): a file written by
 * a newer version keeps its unknown fields when an older one saves it.
 */

export const WORKFLOW_FORMAT = 'oxytocin.workflow';
export const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PORT_NAME_PATTERN = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const NODE_TYPE_ID_PATTERN = /^(oxy|custom)\.[a-z0-9][a-z0-9-]{0,47}$/;

export const PortTypeSchema = z.enum(PORT_TYPES);

export const PortDefSchema = z.looseObject({
  name: z.string().regex(PORT_NAME_PATTERN),
  label: z.string().min(1).max(60),
  type: PortTypeSchema,
  description: z.string().max(500).default(''),
  /** Inputs: default true. */
  required: z.boolean().optional(),
  /** Inputs: accepts several links (the value is the ordered list). */
  list: z.boolean().optional(),
  /** Inputs: the widget that feeds this input while no link is connected ("convert widget to input"). */
  widget: z.string().max(32).optional(),
  /** Outputs: copied to the run history before cleanup. */
  keep: z.boolean().optional(),
  /** DOCUMENT outputs: headings the engine requires ("## Requirements"). */
  sections: z.array(z.string().max(120)).max(20).optional(),
});
export type PortDef = z.output<typeof PortDefSchema>;

const WidgetBase = { name: z.string().regex(PORT_NAME_PATTERN), label: z.string().min(1).max(60) };
export const WidgetDefSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    ...WidgetBase,
    kind: z.literal('text'),
    multiline: z.boolean().optional(),
    default: z.string().optional(),
  }),
  z.looseObject({
    ...WidgetBase,
    kind: z.literal('number'),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    default: z.number(),
  }),
  z.looseObject({
    ...WidgetBase,
    kind: z.literal('select'),
    options: z
      .array(z.object({ value: z.string().max(60), label: z.string().max(80) }))
      .min(1)
      .max(20),
    default: z.string(),
  }),
  z.looseObject({ ...WidgetBase, kind: z.literal('toggle'), default: z.boolean() }),
  z.looseObject({
    ...WidgetBase,
    kind: z.literal('path'),
    mode: z.enum(['file', 'folder']).default('file'),
    default: z.string().optional(),
  }),
]);
export type WidgetDef = z.output<typeof WidgetDefSchema>;

export const ACCESS_KINDS = ['read-only', 'edit', 'commit'] as const;
export type Access = (typeof ACCESS_KINDS)[number];

/** Built-in executors (src/shared/workflows/engine.ts runs the pure ones; the service the others). */
export const BUILTIN_EXECUTORS = [
  'input',
  'scratchpad',
  'file',
  'git-changes',
  'approval',
  'join',
  'reroute',
  'show',
  'save-file',
  'to-scratchpad',
  'notify',
] as const;
export type BuiltinExecutorId = (typeof BUILTIN_EXECUTORS)[number];

export const AgentSpecSchema = z.looseObject({
  /** A CLI id (`claude-code`, `codex`, …). */
  launch: EnsembleCliSchema,
  /**
   * Settings → AI agents: the added account (`ai:account:<id>`) or API profile (`ai:profile:<id>`) the CLI runs
   * with. Empty: the CLI's own sign-in.
   */
  launchId: z.string().startsWith('ai:').max(200).optional(),
  /** Empty: the CLI's default. */
  model: z.string().trim().max(200).optional(),
  /** Empty: the model's default. */
  effort: z.string().trim().max(40).optional(),
  permissionMode: PermissionModeSchema.optional(),
  extraArgs: z.array(z.string().max(2000)).max(40).optional(),
  customCommand: z.string().max(2000).optional(),
});
export type AgentSpec = z.output<typeof AgentSpecSchema>;

export const ExecutorSchema = z.discriminatedUnion('kind', [
  z.looseObject({ kind: z.literal('builtin'), id: z.enum(BUILTIN_EXECUTORS) }),
  z.looseObject({
    kind: z.literal('agent'),
    /** Built-in nodes: the skill id (src/shared/workflows/skills.ts); custom nodes: the skill text. */
    skill: z.string().max(40_000),
    access: z.enum(ACCESS_KINDS),
    defaults: AgentSpecSchema.partial().optional(),
    session: z.enum(['fresh', 'continue-allowed']).optional(),
    /** The node's REVIEW-like output carries a verdict (approve / changes). */
    verdict: z.boolean().optional(),
  }),
]);
export type Executor = z.output<typeof ExecutorSchema>;

export const NODE_CATEGORIES = ['Input', 'Agents', 'Control', 'Git', 'Output', 'Custom'] as const;

export const NodeTypeDefSchema = z.looseObject({
  id: z.string().regex(NODE_TYPE_ID_PATTERN),
  version: z.number().int().min(1),
  title: z.string().min(1).max(60),
  category: z.enum(NODE_CATEGORIES),
  description: z.string().max(1000),
  color: RoleColorSchema.optional(),
  inputs: z.array(PortDefSchema).min(1).max(16),
  outputs: z.array(PortDefSchema).min(1).max(16),
  widgets: z.array(WidgetDefSchema).max(24),
  executor: ExecutorSchema,
  /** Output → input pass-through when the node is bypassed. */
  bypass: z.record(z.string(), z.string()).optional(),
  /** Offered as a switch in the run dialog (Approval, Commit, Save to file). */
  optional: z.boolean().optional(),
  /** Changes the working tree (serialized). Derived for agent access 'edit' | 'commit'. */
  writes: z.boolean().optional(),
});
export type NodeTypeDef = z.output<typeof NodeTypeDefSchema>;

export const NODE_MODES = ['active', 'bypassed', 'muted'] as const;
export const NodeModeSchema = z.enum(NODE_MODES);
export type NodeMode = z.infer<typeof NodeModeSchema>;

export const WorkflowNodeSchema = z.looseObject({
  id: z.string().regex(NODE_ID_PATTERN),
  type: z.string().max(64),
  typeVersion: z.number().int().min(1).default(1),
  title: z.string().max(80).optional(),
  pos: z.tuple([z.number(), z.number()]),
  size: z.tuple([z.number(), z.number()]).optional(),
  mode: NodeModeSchema.default('active'),
  widgets: z.record(z.string(), z.unknown()).default({}),
  /** Widgets shown as input sockets. */
  widgetInputs: z.array(z.string()).optional(),
  agent: z.union([AgentSpecSchema, z.literal('inherit')]).optional(),
  session: z.looseObject({ continueFrom: z.string() }).optional(),
  color: RoleColorSchema.optional(),
  /** Collapsed on the canvas. */
  collapsed: z.boolean().optional(),
});
export type WorkflowNode = z.output<typeof WorkflowNodeSchema>;

export const WorkflowLinkSchema = z.looseObject({
  id: z.string().min(1).max(40),
  from: z.tuple([z.string(), z.string()]),
  to: z.tuple([z.string(), z.string()]),
  /** Loop groups only: feeds the next iteration. */
  carried: z.boolean().optional(),
});
export type WorkflowLink = z.output<typeof WorkflowLinkSchema>;

export const LoopSettingsSchema = z.looseObject({
  maxIterations: z.number().int().min(1).max(10).default(2),
  until: z.looseObject({ node: z.string(), port: z.string(), equals: z.enum(['approve', 'pass']) }).optional(),
  finalCheck: z.boolean().default(true),
  onLimit: z.enum(['ask', 'continue', 'fail']).default('ask'),
});
export type LoopSettings = z.output<typeof LoopSettingsSchema>;

export const WorkflowGroupSchema = z.looseObject({
  id: z.string().min(1).max(40),
  title: z.string().max(80).default(''),
  nodes: z.array(z.string()).max(200),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  color: RoleColorSchema.optional(),
  loop: LoopSettingsSchema.optional(),
});
export type WorkflowGroup = z.output<typeof WorkflowGroupSchema>;

export const WorkflowNoteSchema = z.looseObject({
  id: z.string().min(1).max(40),
  text: z.string().max(10_000),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
});
export type WorkflowNote = z.output<typeof WorkflowNoteSchema>;

export const WorkflowSettingsSchema = z.looseObject({
  instructions: z.string().max(40_000).default(''),
  workspace: z.enum(['current-checkout', 'worktree']).default('current-checkout'),
  maxConcurrentAgents: z.number().int().min(1).max(8).default(3),
  maxCostUsd: z.number().positive().optional(),
  maxDurationMin: z.number().positive().optional(),
  keepFiles: z.enum(['never', 'on-failure', 'always']).default('on-failure'),
});
export type WorkflowSettings = z.output<typeof WorkflowSettingsSchema>;

export const WorkflowSchema = z.looseObject({
  format: z.literal(WORKFLOW_FORMAT),
  v: z.literal(1),
  id: z.string().regex(WORKFLOW_ID_PATTERN),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000).default(''),
  builtin: z.boolean().optional(),
  defaults: z.looseObject({ agent: AgentSpecSchema }),
  settings: WorkflowSettingsSchema,
  nodes: z.array(WorkflowNodeSchema).max(300),
  links: z.array(WorkflowLinkSchema).max(1000),
  groups: z.array(WorkflowGroupSchema).max(100).default([]),
  notes: z.array(WorkflowNoteSchema).max(100).default([]),
  createdAt: z.number().default(0),
  updatedAt: z.number().default(0),
});
export type Workflow = z.output<typeof WorkflowSchema>;
export type WorkflowInput = z.input<typeof WorkflowSchema>;

// ── runs ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const RUN_STATUSES = [
  'queued',
  'preparing',
  'running',
  'paused',
  'done',
  'failed',
  'stopped',
  'interrupted',
] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const isActiveRunStatus = (s: RunStatus): boolean =>
  s === 'queued' || s === 'preparing' || s === 'running' || s === 'paused';

export const NODE_STATUSES = [
  'pending',
  'ready',
  'starting',
  'running',
  'waiting-user',
  'done',
  'failed',
  'bypassed',
  'muted',
  'skipped',
  'stopped',
] as const;
export const NodeStatusSchema = z.enum(NODE_STATUSES);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const isFinishedNodeStatus = (s: NodeStatus): boolean =>
  s === 'done' || s === 'bypassed' || s === 'muted' || s === 'skipped';

export const ChangedFileSchema = z.looseObject({
  path: z.string(),
  status: z.string().max(4),
  oldPath: z.string().optional(),
  add: z.number().optional(),
  del: z.number().optional(),
  /** Already dirty at the run's baseline (mixes the user's and the run's edits). */
  overlapping: z.boolean().optional(),
});
export type ChangedFile = z.output<typeof ChangedFileSchema>;

export const ChangesetSchema = z.looseObject({
  baseTree: z.string(),
  tree: z.string(),
  files: z.array(ChangedFileSchema),
  stat: z.object({ add: z.number(), del: z.number() }),
});
export type Changeset = z.output<typeof ChangesetSchema>;

export const PortValueSchema = z.looseObject({
  type: PortTypeSchema,
  /** TEXT, VERDICT. */
  text: z.string().optional(),
  /** DOCUMENT and subtypes: the Markdown. */
  content: z.string().optional(),
  /** Where the document lives in the run folder (relative), when an agent submitted it. */
  file: z.string().optional(),
  /** FILES. */
  files: z.array(z.string()).optional(),
  changeset: ChangesetSchema.optional(),
  /** verdict, findings, title, exitCode, sha, message… */
  meta: z.record(z.string(), z.unknown()).optional(),
  /** The execution that produced it. */
  from: z.string().optional(),
  producedAt: z.number().default(0),
});
export type PortValue = z.output<typeof PortValueSchema>;

export const AgentLiveSchema = z.enum(['starting', 'idle', 'working', 'waiting', 'exited']);
export type WorkflowAgentLive = z.infer<typeof AgentLiveSchema>;

export const ExecutionAgentSchema = z.looseObject({
  spec: AgentSpecSchema,
  terminalId: z.string().optional(),
  cliSessionId: z.string().optional(),
  /** The node whose session this execution continues (or its own). */
  sessionRoot: z.string().optional(),
  live: AgentLiveSchema.optional(),
  /** Whether the assignment was typed (or given at start-up). */
  delivered: z.boolean().optional(),
  deliveredAt: z.number().optional(),
  delivering: z.boolean().optional(),
  lastWorkingAt: z.number().optional(),
  idleSince: z.number().optional(),
  reminders: z.number().default(0),
  costUsd: z.number().optional(),
  tokens: z.number().optional(),
  usedTerminals: z.array(z.string()).optional(),
  usedSessions: z.array(z.string()).optional(),
  progress: z.string().optional(),
  /** A pending message to type when the agent is idle (revision, answer, reminder). */
  pending: z.string().optional(),
  /** The pending message being typed now (a message queued meanwhile stays pending). */
  sending: z.string().optional(),
  startedAt: z.number().optional(),
  stuckReported: z.boolean().optional(),
  fallbackChecked: z.boolean().optional(),
  /** A later node continued this session. */
  handedOver: z.boolean().optional(),
});
export type ExecutionAgent = z.output<typeof ExecutionAgentSchema>;

export const NodeExecutionSchema = z.looseObject({
  key: z.string(),
  nodeId: z.string(),
  iteration: z.number().int().optional(),
  status: NodeStatusSchema,
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  inputs: z.record(z.string(), z.array(PortValueSchema)).default({}),
  outputs: z.record(z.string(), PortValueSchema).default({}),
  agent: ExecutionAgentSchema.optional(),
  attempts: z.number().int().default(1),
  revisions: z.number().int().default(0),
  /** An approval waits for this execution's revision. */
  revisionFor: z.string().optional(),
  error: z.string().optional(),
  /** Short text on the node card: "approve", "3 findings", "12 files". */
  outcome: z.string().optional(),
  /** Why the node was skipped. */
  reason: z.string().optional(),
  summary: z.string().optional(),
});
export type NodeExecution = z.output<typeof NodeExecutionSchema>;

export const NEED_KINDS = [
  'approval',
  'question',
  'node-failed',
  'loop-limit',
  'agent-stuck',
  'delivery-failed',
  'limit',
] as const;
export const NeedSchema = z.looseObject({
  id: z.string(),
  kind: z.enum(NEED_KINDS),
  key: z.string().optional(),
  groupId: z.string().optional(),
  text: z.string(),
  at: z.number(),
});
export type Need = z.output<typeof NeedSchema>;

export const RunEventSchema = z.looseObject({
  id: z.number().int(),
  at: z.number(),
  key: z.string().optional(),
  level: z.enum(['info', 'warning', 'error']).default('info'),
  text: z.string(),
});
export type RunEvent = z.output<typeof RunEventSchema>;

export const LoopStateSchema = z.looseObject({
  iteration: z.number().int().min(1),
  /** The iteration count allowed (maxIterations + extra rounds the user granted). */
  limit: z.number().int().min(1),
  /** The current iteration only runs the checking node (final check). */
  checkOnly: z.boolean().optional(),
  done: z.boolean().default(false),
  exitReason: z.enum(['until', 'limit', 'user']).optional(),
  /** The final verdict (from the until node). */
  verdict: z.string().optional(),
  /** Waiting for the user's decision at the limit. */
  asking: z.boolean().optional(),
});
export type LoopState = z.output<typeof LoopStateSchema>;

export const RunResultSchema = z.looseObject({
  nodeId: z.string(),
  title: z.string(),
  value: PortValueSchema,
  open: z.boolean().default(true),
});
export type RunResult = z.output<typeof RunResultSchema>;

export const WorkspaceStateSchema = z.looseObject({
  mode: z.enum(['current-checkout', 'worktree']),
  path: z.string(),
  isRepo: z.boolean().default(false),
  branch: z.string().optional(),
  head: z.string().optional(),
  baseline: z.looseObject({ tree: z.string(), dirtyFiles: z.array(z.string()) }).optional(),
});
export type WorkspaceState = z.output<typeof WorkspaceStateSchema>;

export const WorkflowRunSchema = z.looseObject({
  v: z.literal(1),
  id: z.string(),
  projectId: z.string(),
  /** Frozen copy with the run's overrides applied. */
  workflow: WorkflowSchema,
  status: RunStatusSchema,
  /** Values typed in the run dialog (by Input node id). */
  inputs: z.record(z.string(), z.string()).default({}),
  workspace: WorkspaceStateSchema.optional(),
  executions: z.record(z.string(), NodeExecutionSchema).default({}),
  loops: z.record(z.string(), LoopStateSchema).default({}),
  needs: z.array(NeedSchema).default([]),
  events: z.array(RunEventSchema).default([]),
  eventCount: z.number().int().default(0),
  results: z.array(RunResultSchema).default([]),
  /** Documents of `keep` outputs, kept after the run's files are removed. */
  history: z
    .looseObject({
      documents: z.array(
        z.looseObject({ nodeId: z.string(), port: z.string(), title: z.string(), content: z.string() }),
      ),
    })
    .default({ documents: [] }),
  createdAt: z.number(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  costUsd: z.number().optional(),
  error: z.string().optional(),
  /** Whether the run's files in `.oxy/workflows/runs/<id>` were removed. */
  filesRemoved: z.boolean().optional(),
  /** What retried executions cost (their sessions, so a resumed session is not counted twice). */
  retiredUsage: z
    .array(z.object({ costUsd: z.number(), tokens: z.number(), sessions: z.array(z.string()) }))
    .optional(),
  /** Attempts of executions that were retried (by key). */
  retried: z.record(z.string(), z.number()).optional(),
  /** CLI sessions to resume when a retried execution starts again (by key). */
  resumeSessions: z.record(z.string(), z.string()).optional(),
  /** The user continued past a cost or time limit. */
  limitAcknowledged: z.boolean().optional(),
  seq: z.number().int().default(0),
});
export type WorkflowRun = z.output<typeof WorkflowRunSchema>;

// ── submissions (oxy_workflow_submit) ─────────────────────────────────────────────────────────────────────────

export const MAX_DOCUMENT_BYTES = 200_000;

export const WorkflowSubmissionSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  outputs: z
    .record(
      z.string(),
      z.object({ content: z.string().max(MAX_DOCUMENT_BYTES).optional(), path: z.string().max(1000).optional() }),
    )
    .default({}),
  verdict: z.enum(['approve', 'changes']).optional(),
  findings: z.array(FindingSchema).max(200).optional(),
  confirmNoChanges: z.boolean().optional(),
});
export type WorkflowSubmission = z.output<typeof WorkflowSubmissionSchema>;
