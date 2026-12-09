# Workflows — system design

> Part of the [Workflows plan](README.md). Verified against Oxytocin 0.9.19 (`4cf887b`).

## Contents

1. [Architecture](#1-architecture)
2. [Code layout and reuse](#2-code-layout-and-reuse)
3. [Port types](#3-port-types)
4. [Data model](#4-data-model)
5. [Execution engine](#5-execution-engine)
6. [Working-tree snapshots (`CHANGESET`)](#6-working-tree-snapshots-changeset)
7. [Agent execution](#7-agent-execution)
8. [Files, storage and cleanup](#8-files-storage-and-cleanup)
9. [IPC, services and host RPC](#9-ipc-services-and-host-rpc)
10. [Security](#10-security)
11. [Testing strategy](#11-testing-strategy)

---

## 1. Architecture

```
 Renderer (React)                         Main                                    Hosts
 ┌───────────────────────────┐   IPC    ┌─────────────────────────────────┐  RPC  ┌───────────────────────────┐
 │ features/workflows        │◀───────▶│ services/workflows               │◀────▶│ Workspace Host            │
 │  LibraryPanel             │ zod      │  WorkflowLibrary (files, watch)  │       │  workflowSnapshot         │
 │  Canvas (@xyflow/react)   │ contracts│  WorkflowService (runs)          │       │  workflowDiff / files     │
 │  NodePalette / Search     │          │   └ reduce() from shared engine  │       │  workflowCommitCheck      │
 │  RunView / NodeDrawer     │          │  RunStore (userData/workflows)   │       │  worktrees (from Ensemble)│
 │  ApprovalDialog / Summary │          │  OxyRunFiles (.oxy/workflows)    │       ├───────────────────────────┤
 │  TerminalView (reused)    │◀─port───▶│  AgentRuntime (from Ensemble)    │◀────▶│ PTY Host (agent terminals)│
 └───────────────────────────┘          │  WorkflowTools (/mcp/workflows)  │       └───────────────────────────┘
                                        └─────────────────────────────────┘
                                                ▲  HTTP (bearer token per node execution)
                                                │
                                   Agent CLIs in background terminals (Claude Code, Codex, Gemini CLI, OpenCode)
```

- **`src/shared/workflows`** — pure TypeScript: schemas, port types and compatibility, the built-in node catalog,
  graph validation, the **engine reducer** `reduce(workflow, run, event, now) → { run, effects }`, prompt composition
  and built-in skills (as string constants generated from the Markdown in this folder). No I/O, fully unit-tested —
  the same pattern as `src/shared/ensemble/conductor.ts`.
- **`src/main/services/workflows`** — executes effects: starts agents, writes files in `.oxy/workflows`, asks the
  Workspace Host for snapshots, serves the MCP tools, persists runs, publishes state to the renderer.
- **Workspace Host** — all git work (snapshots, diffs, commit verification, worktrees) off the main thread, always
  `git --no-optional-locks`.
- **Renderer** — library, canvas editor, run view. Terminal output flows over the existing MessagePort, never through
  React state.

## 2. Code layout and reuse

### 2.1 New modules

```
src/shared/agent-runtime/        (moved from src/shared/ensemble in Stage 01)
  clis.ts                        CLI_INFO: models, efforts, permission modes per CLI
src/shared/workflows/
  types.ts                       port types, colors, compatibility, coercions
  schema.ts                      zod: NodeTypeDef, Workflow, Node, Link, Group, Run, Submission
  catalog/                       built-in node type definitions (one file per category)
  builtin-workflows/             feature, review-fix, research, bugfix, spec-only (from docs/…/examples)
  skills/                        built-in skills as string constants (+ test that they match the docs)
  validate.ts                    graph validation (errors/warnings per node, link, group)
  engine.ts                      reduce(), initialRun(), tickDue()
  loop.ts                        loop group expansion and carried values
  prompt.ts                      protocol text, assignment message, input listing
  layout.ts                      auto-layout (layered, left → right)
src/main/services/agent-runtime/ (moved from src/main/services/ensemble in Stage 01)
  adapters.ts  prompt-delivery.ts  cli-detect.ts  live-agents.ts (extracted from EnsembleService)
src/main/services/workflows/
  workflow-library.ts            ~/.oxytocin/workflows: list, read, write, watch, import/export
  custom-nodes.ts                custom_nodes/<id>/node.json + skill.md loading and validation
  workflow-service.ts            runs: dispatch events, execute effects, queue per checkout
  run-store.ts                   userData/workflows/runs/<runId>.json + events.jsonl (like EnsembleStore)
  oxy-run-files.ts               .oxy/workflows layout, safe paths, cleanup, startup sweep
  workflow-tools.ts              /mcp/workflows tool definitions and dispatch
  claude-settings.ts             per-node --settings allow rules (as plugins/task does)
src/workspace-host/git/
  workflow-git.ts                snapshot (temporary index), diff, file list, commit check
src/renderer/src/features/workflows/
  WorkflowsPanel.tsx  LibraryList.tsx  Canvas.tsx  nodes/*.tsx  widgets/*.tsx  NodePalette.tsx
  NodeSearch.tsx  WorkflowSettings.tsx  RunDialog.tsx  RunView.tsx  NodeDrawer.tsx  ApprovalDialog.tsx
  SummaryView.tsx  workflows-store.ts  editor-store.ts (undo/redo)  workflows.css
```

### 2.2 Reused without change of behavior

| Existing | Used for |
| --- | --- |
| `src/main/services/ensemble/adapters.ts` (`buildLaunch`, `LaunchContext`) | Command line, env and MCP config per CLI. The `EnsembleAgent` parameter becomes a neutral `AgentSpec` (cli, model, effort, permissionMode, readOnly, extraArgs, env, customCommand). |
| `prompt-delivery.ts` (`deliver`, `oneLine`, `BLOCKING_PROMPT`) | Typing assignments, revisions and reminders reliably (long pastes, Codex on Windows). |
| `agent-launcher.ts` (`startupPromptArgs`) | First assignment on the command line when the CLI supports it. |
| Live agent states (Claude registry, heuristics) in `EnsembleService` | Node states *working / idle / waiting*. Extracted into `live-agents.ts`. |
| `ensemble-git.ts` worktree functions | Worktree workspace mode and the finish dialog. |
| `EnsembleStore` pattern | `RunStore` (debounced atomic writes, `events.jsonl`, corrupt files moved aside). |
| `writeFileAtomic`, `safeDirectory` (Code Map) | Every write in `.oxy/workflows`. |
| Usage Monitor `usage.totals` | Cost and tokens per node (groups by CLI session id and terminal id). |
| `MarkdownPreview`/`markdown-it` renderer, Monaco | Documents in the drawer and the approval dialog (view + edit). |
| `TerminalView` | Agent terminals in the node drawer. |
| AI Agents (profiles, accounts) | Launch choices in the agent picker. |

### 2.3 Canvas library

`@xyflow/react` 13.x (MIT; peers `react >= 18`). Custom node components render ports as handles with typed ids
(`in:<port>` / `out:<port>`), widgets as React inputs styled with tokens, `isValidConnection` delegates to
`types.ts`. Groups are parent nodes; loop groups add a header with their settings. Stage 00 confirms: 100 nodes at
60 fps, keyboard selection, `pointer-events` with dockview drag and drop, React 19 compatibility, bundle size.
Fallback if the spike fails: litegraph.js fork (MIT) wrapped in a canvas element.

## 3. Port types

Types are uppercase identifiers like ComfyUI's. Each has a color token (`--wf-type-<name>` in `tokens.css`) and a
value representation in the run.

| Type | Color token | Value in a run | Shown as |
| --- | --- | --- | --- |
| `TEXT` | `--wf-type-text` (yellow) | Inline string (≤ 64 KB; longer becomes a file) | Text |
| `DOCUMENT` | `--wf-type-document` (orange) | Markdown file in the run folder + metadata (`title`, `bytes`) | Rendered Markdown |
| `SPEC` ⊂ `DOCUMENT` | `--wf-type-spec` (amber) | Document following the spec outline (requirement ids `R1…`) | Rendered, requirement list |
| `PLAN` ⊂ `DOCUMENT` | `--wf-type-plan` (amber) | Document following the plan outline (Task's outline) | Steps |
| `REVIEW` ⊂ `DOCUMENT` | `--wf-type-review` (red) | Document + `verdict` (`approve`/`changes`) + findings | Verdict badge, findings |
| `RESEARCH` ⊂ `DOCUMENT` | `--wf-type-research` (sky) | Document with sources | Rendered |
| `SUMMARY` ⊂ `DOCUMENT` | `--wf-type-summary` (green) | Document | Rendered |
| `CHANGESET` | `--wf-type-changeset` (violet) | `{ checkout, baseTree, tree, files[], stat }` — a snapshot handle ([§6](#6-working-tree-snapshots-changeset)) | File list + diff |
| `COMMIT` | `--wf-type-commit` (teal) | `{ sha, message, files[] }` | Commit line |
| `FILES` | `--wf-type-files` (blue) | List of project-relative paths | List |
| `RESULT` | `--wf-type-result` (pink) | Command result `{ exitCode, outputFile, tail }` | Exit code, tail |
| `VERDICT` | `--wf-type-verdict` (red-light) | `approve` \| `changes` (also `pass` \| `fail` from RESULT) | Badge |
| `*` (any) | `--wf-type-any` (grey) | Pass-through of whatever arrives (Reroute, Join of same types) | — |

Compatibility of a link `from` → `to` (checked in the editor and again by the engine):

1. Same type, or `from` is a subtype of `to` (`SPEC` → `DOCUMENT`).
2. Coercions (shown with a small conversion marker on the link):
   - `DOCUMENT` (and subtypes) → `TEXT`: the document's content (clipped to 24 KB with a pointer to the file, like
     Ensemble's `clip`).
   - `TEXT` → `DOCUMENT`: the engine writes the text to a file.
   - `REVIEW` → `VERDICT`, `RESULT` → `VERDICT` (`exitCode == 0` → `pass`).
   - `CHANGESET` → `FILES` (the changed files).
3. `*` accepts anything; an output `*` takes the type of its input link (Reroute).
4. Everything else is refused.

List inputs (`list: true`) accept several links of compatible types; the value is the ordered list (by link order,
which the user can reorder in the node's drawer).

## 4. Data model

All schemas are zod in `src/shared/workflows/schema.ts`, read tolerantly (`z.looseObject`) like Ensemble's, so a file
written by a newer version keeps unknown fields.

### 4.1 Node type definition

```ts
type PortType = 'TEXT' | 'DOCUMENT' | 'SPEC' | 'PLAN' | 'REVIEW' | 'RESEARCH' | 'SUMMARY'
  | 'CHANGESET' | 'COMMIT' | 'FILES' | 'RESULT' | 'VERDICT' | '*';

interface PortDef {
  name: string;                 // identifier: /^[a-z][a-zA-Z0-9]{0,31}$/
  label: string;
  type: PortType;
  description: string;          // shown in tooltips and given to the agent ("The approved specification")
  required?: boolean;           // inputs; default true
  list?: boolean;               // inputs: accepts several links
  keep?: boolean;               // outputs: copied to run history before cleanup
  sections?: string[];          // DOCUMENT outputs: headings the engine requires ("## Requirements")
}

type WidgetDef =
  | { name: string; label: string; kind: 'text'; multiline?: boolean; default?: string; asInput?: PortType }
  | { name: string; label: string; kind: 'number'; min?: number; max?: number; step?: number; default: number }
  | { name: string; label: string; kind: 'select'; options: { value: string; label: string }[]; default: string }
  | { name: string; label: string; kind: 'toggle'; default: boolean }
  | { name: string; label: string; kind: 'path'; mode: 'file' | 'folder'; default?: string; asInput?: 'FILES' };

interface NodeTypeDef {
  id: string;                   // 'oxy.review' | 'custom.security-audit'
  version: number;              // bump when ports change
  title: string;
  category: 'Input' | 'Agents' | 'Control' | 'Git' | 'Output' | 'Custom';
  description: string;
  color?: RoleColor;            // palette names (tokens), as Ensemble's ROLE_COLORS
  inputs: PortDef[];            // >= 1 (a widget with `asInput` counts for source nodes)
  outputs: PortDef[];           // >= 1
  widgets: WidgetDef[];
  executor:
    | { kind: 'builtin'; id: BuiltinExecutorId }
    | { kind: 'agent'; skill: string; access: 'read-only' | 'edit' | 'commit';
        defaults?: Partial<AgentSpec>; session?: 'fresh' | 'continue-allowed'; verdict?: boolean }
    | { kind: 'command'; command: string; cwd?: 'project' | 'run'; timeoutSec?: number;
        output: { port: string; from: 'stdout' | 'file'; file?: string } };
  bypass?: Record<string /* output */, string /* input */>;   // pass-through when bypassed
  optional?: boolean;           // offered as a toggle in the run dialog (Approve, Commit, Save to file)
  writes?: boolean;             // changes the working tree (serialized; derived for agent access 'edit'|'commit')
}
```

Rule (owner requirement): every node type has **at least one input and one output**. Source nodes satisfy it with a
widget that can be converted to an input (`asInput`), e.g. Input's `text`; terminal nodes (Show, Save to file, Notify)
pass their input through as an output so they can be chained.

### 4.2 Workflow

```ts
interface AgentSpec {
  launch: string;               // 'claude-code' | 'codex' | 'gemini-cli' | 'opencode' | 'custom' | '<AI profile id>'
  model?: string;               // empty: the CLI's default
  effort?: string;              // empty: the model's default
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  customCommand?: string;
}

interface WorkflowNode {
  id: string;                   // unique in the workflow: /^[a-z0-9][a-z0-9-]{0,31}$/
  type: string;                 // NodeTypeDef.id
  typeVersion: number;
  title?: string;               // overrides the type title on the canvas
  pos: [number, number];
  size?: [number, number];
  mode: 'active' | 'bypassed' | 'muted';
  widgets: Record<string, unknown>;
  widgetInputs?: string[];      // widgets converted to inputs
  agent?: AgentSpec | 'inherit';// agent nodes; default 'inherit'
  session?: { continueFrom: string /* node id */ };   // agent nodes with session 'continue-allowed'
  color?: RoleColor;
}

interface WorkflowLink {
  id: string;
  from: [nodeId: string, port: string];
  to: [nodeId: string, port: string];
  carried?: boolean;            // loop groups only: feeds the next iteration
}

interface WorkflowGroup {
  id: string;
  title: string;
  nodes: string[];
  bounds: [x: number, y: number, w: number, h: number];
  color?: RoleColor;
  loop?: {
    maxIterations: number;      // 1–10, default 2
    until?: { node: string; port: string; equals: 'approve' | 'pass' };
    finalCheck?: boolean;       // after the last iteration, run the nodes up to the `until` node once more
    onLimit: 'ask' | 'continue' | 'fail';
  };
}

interface Workflow {
  format: 'oxytocin.workflow';
  v: 1;
  id: string;
  name: string;
  description: string;
  builtin?: boolean;
  defaults: { agent: AgentSpec };
  settings: {
    instructions: string;       // appended to every agent node's assignment
    workspace: 'current-checkout' | 'worktree';
    maxConcurrentAgents: number;// 1–8, default 3
    maxCostUsd?: number;
    maxDurationMin?: number;
    keepFiles: 'never' | 'on-failure' | 'always';
  };
  nodes: WorkflowNode[];
  links: WorkflowLink[];
  groups: WorkflowGroup[];
  notes: { id: string; text: string; bounds: [number, number, number, number] }[];
  createdAt: number;
  updatedAt: number;
}
```

### 4.3 Run

```ts
type RunStatus = 'queued' | 'preparing' | 'running' | 'paused' | 'done' | 'failed' | 'stopped' | 'interrupted';
type NodeStatus = 'pending' | 'ready' | 'queued' | 'starting' | 'running' | 'waiting-user'
  | 'done' | 'failed' | 'bypassed' | 'muted' | 'skipped' | 'stopped';

interface PortValue {          // one produced value
  type: PortType;
  text?: string;               // TEXT, VERDICT
  file?: string;               // DOCUMENT and subtypes: path relative to the run folder
  meta?: Record<string, unknown>; // verdict, findings, title, bytes, exitCode, sha…
  changeset?: { baseTree: string; tree: string; files: ChangedFile[]; stat: { add: number; del: number } };
  producedAt: number;
}

interface NodeExecution {      // one execution of a node (loops and revisions create several)
  key: string;                 // '<nodeId>' or '<nodeId>#<iteration>' or with '.r<revision>'
  nodeId: string;
  iteration?: number;
  status: NodeStatus;
  startedAt?: number; endedAt?: number;
  inputs: Record<string, PortValue | PortValue[]>;
  outputs: Record<string, PortValue>;
  agent?: { terminalId?: string; cliSessionId?: string; token?: string /* never persisted */;
            live?: AgentLive; reminders: number; costUsd?: number; tokens?: number; takenOver?: boolean };
  attempts: number;
  error?: string;
  outcome?: string;            // short text on the node card: "approve", "3 findings", "exit 1", "12 files"
}

interface WorkflowRun {
  v: 1;
  id: string;                  // 'run-<yyyymmdd>-<hhmm>-<4 chars>'
  projectId: string;
  workflow: Workflow;          // frozen copy
  status: RunStatus;
  inputs: Record<string, string>;   // values typed in the run dialog (by node id)
  overrides: { modes: Record<string, 'active' | 'bypassed' | 'muted'>; agents: Record<string, AgentSpec> };
  workspace: { mode: 'current-checkout' | 'worktree'; path: string; branch?: string; baseCommit?: string;
               baseline?: { tree: string; dirtyFiles: string[] } };
  executions: Record<string, NodeExecution>;
  loops: Record<string, { iteration: number; done: boolean; exitReason?: 'until' | 'limit' | 'user' }>;
  needs: Need[];               // inbox: approvals, failures, limits (as Ensemble's needs)
  events: RunEvent[];          // latest; the rest in events.jsonl
  eventCount: number;
  history: { documents: { port: string; nodeId: string; title: string; content: string }[] }; // kept docs
  startedAt?: number; endedAt?: number; activeMs: number; runningSince?: number;
  costUsd?: number;
  error?: string;
  seq: number;
}
```

## 5. Execution engine

### 5.1 Reducer

The engine is a pure state machine, like Ensemble's conductor:

```ts
type EngineEvent =
  | { type: 'start' } | { type: 'pause' } | { type: 'resume' } | { type: 'stop' }
  | { type: 'workspace-ready'; workspace: WorkflowRun['workspace'] } | { type: 'workspace-failed'; error: string }
  | { type: 'node-started'; key: string; terminalId?: string; cliSessionId?: string }
  | { type: 'node-start-failed'; key: string; error: string }
  | { type: 'agent-state'; key: string; state: AgentLive }
  | { type: 'submit'; key: string; submission: WorkflowSubmission }       // validated by the service first
  | { type: 'builtin-done'; key: string; outputs: Record<string, PortValue> }
  | { type: 'builtin-failed'; key: string; error: string }
  | { type: 'snapshot-done'; key: string; port: string; value: PortValue }
  | { type: 'approval'; key: string; decision: 'approve' | 'changes' | 'reject'; comment?: string; editedFile?: string }
  | { type: 'loop-limit-decision'; groupId: string; decision: 'one-more' | 'continue' | 'stop' }
  | { type: 'retry'; key: string } | { type: 'run-from'; nodeId: string } | { type: 'mark-done'; key: string; outputs: … }
  | { type: 'take-over'; key: string } | { type: 'hand-back'; key: string }
  | { type: 'usage'; costs: Record<string, { costUsd: number; tokens: number }> }
  | { type: 'tick' };

type EngineEffect =
  | { type: 'prepare-workspace' }
  | { type: 'write-inputs'; key: string }                 // materialize inputs + assignment file in the node folder
  | { type: 'start-agent'; key: string; resume?: boolean }
  | { type: 'deliver'; key: string; text: string; deliveryId: string }
  | { type: 'stop-agent'; key: string; close: boolean }
  | { type: 'run-builtin'; key: string }                  // Input, Scratchpad, File, Join, Save, Show…
  | { type: 'run-command'; key: string }
  | { type: 'snapshot'; key: string; port: string }        // CHANGESET after a writer
  | { type: 'verify-commit'; key: string }
  | { type: 'notify'; level: 'info' | 'warning' | 'error'; title: string; body: string }
  | { type: 'keep-documents' }                             // copy `keep` outputs to history
  | { type: 'cleanup'; reason: 'success' | 'discard' | 'retention' };
```

`reduce(workflow, run, event, now)` returns the next run and effects; the service executes effects and feeds their
results back as events. Every rule below is unit-tested on the reducer.

### 5.2 Preparing a run

1. Resolve the frozen workflow: apply run-dialog overrides (modes, agents), replace `inherit` agents with the default.
2. Validate ([§5.9](#59-validation)); errors refuse the run.
3. `prepare-workspace`: current checkout → record `baseline` (snapshot tree of the working tree before the run,
   [§6](#6-working-tree-snapshots-changeset)) and the dirty files; worktree → create it (Ensemble code) and record
   `baseCommit`.
4. Create `.oxy/workflows/runs/<runId>/` ([§8.1](#81-oxyworkflows)).
5. Mark muted nodes `muted`, bypassed nodes `bypassed`, propagate *skipped* ([§5.5](#55-bypass-mute-skip)).
6. Status `running`; schedule.

### 5.3 Scheduling

A node execution is **ready** when every required input has a value (or is satisfied by a widget) and every link
source upstream is finished (`done`, `bypassed`) — optional inputs whose source is `skipped`/`muted` are simply
absent. The scheduler, on every event:

1. Collects ready executions in topological order (ties: canvas position, top-left first — deterministic).
2. Starts builtin and command executions immediately (commands count toward the concurrency limit).
3. Starts agent executions while `running agents < maxConcurrentAgents`.
4. **Writer lock**: at most one execution with `writes` runs at a time per checkout. Validation already requires
   writers to be ordered by links ([§5.9](#59-validation)), so the lock is a safety net (and covers *Run from here*).
5. Read-only nodes may run while a writer runs **only if** they do not consume a `CHANGESET` (they would read a tree
   in motion). A node consuming a `CHANGESET` waits for that snapshot, which exists only after its writer finished.

### 5.4 Node lifecycle

```
pending ─▶ ready ─▶ (queued) ─▶ starting ─▶ running ─▶ done
                                   │            │  ├─▶ waiting-user (approval, question, not ready, stuck)
                                   │            │  └─▶ failed ─▶ (retry) ─▶ starting
                                   └─────────────┴─▶ stopped (run stopped)
```

- **Agent node done** = a valid `oxy_workflow_submit` was accepted; writers additionally get their `CHANGESET`
  output from a `snapshot` effect taken after the submit, before the node counts as done.
- **Reminders** (Ensemble's numbers): idle 20 s after delivery without submit → reminder; after 2 reminders the
  engine checks for the fallback file `nodes/<key>/out/<port>.md`; if valid, it is accepted (event *accepted from
  file*); otherwise the node is `waiting-user` with *Remind again*, *Open terminal*, *Mark done…* (paste or pick the
  output), *Retry*, *Bypass*, *Stop*.
- **Exited agent** before submit → `failed` (*Retry* restarts: Claude Code resumes its session).
- **Not ready** 90 s after start (login, trust prompt) → `waiting-user` with the terminal.

### 5.5 Bypass, mute, skip

- **Bypassed** node: no execution. Each output listed in the type's `bypass` map takes the value of the mapped input
  (coerced if needed). Outputs without a mapping are *absent*. Validation refuses a bypass when an absent output is
  linked to a **required** input of an active node (message on the node: "Commit can be bypassed: its `changes`
  passes through. `commit` is required by Summary; make that input optional or remove the link").
- **Muted** node: no execution, all outputs absent.
- **Skipped**: an active node with a required input that is absent becomes `skipped` (shown greyed, with the reason).
  Skipping propagates downstream. A run whose every remaining node is skipped finishes as `done` with a notice.

Approval, Commit, Save to file and Notify are `optional: true`: the run dialog shows them as switches that set
bypass for this run only.

### 5.6 Loop groups

A loop group `G` with nodes `N_G`, `maxIterations = M`, `until = (u, port, value)`, `finalCheck`, `onLimit`.

- **Links**: links from outside into `G` give iteration 1 its values. A **carried** link `a.out → b.in` (both in `G`)
  feeds iteration `k+1`'s `b.in` from iteration `k`'s `a.out`; `b.in` usually also has an outside link (the initial
  value, e.g. Implement → Review.changes) — a port may have exactly one initial link and one carried link. Inside one
  iteration, non-carried links form a DAG.
- **Iteration k**: executions `n#k` for `n ∈ N_G` in dependency order. When `u#k` finishes and its `port` value
  equals `value` (`REVIEW.verdict = approve` or `RESULT` pass), the loop **exits**: executions of iteration `k` that
  depend on `u#k` and have not started are marked `skipped (loop done)`.
- **Limit**: after iteration `M` without exit: if `finalCheck`, run iteration `M+1` restricted to `u` and its
  in-group ancestors that are not writers (for Review + Fix: only Review) — its verdict becomes the loop's final
  verdict; then apply `onLimit`: `continue` (go on downstream with the latest values), `fail` (node `failed`, run
  paused), `ask` (need: *One more round* / *Continue* / *Stop*).
- **Values leaving `G`**: a link from `a.out` (in `G`) to a node outside `G` resolves, in this order:
  1. into a **list** input: the values `a.out` produced in every iteration, in order (Summary gets every review and
     every fix's notes); nothing if `a` never ran;
  2. if `a.out` is the source of a carried link: the value of the carried chain — the last produced `a.out`, or, if
     `a` never ran (the loop exited in iteration 1 before `a`), the initial value of the carried target port. Example:
     Review approves at once → Fix never runs → `fix.changes → commit.changes` resolves to Implement's `CHANGESET`;
  3. otherwise: the last produced value (absent if `a` never ran).
- The canvas shows the iteration (`2/2`) on the group header and on each node; the drawer lists executions per
  iteration.

### 5.7 Approvals and revisions

An Approval node (`oxy.approval`) has input `document: DOCUMENT` (any subtype) and output `approved` of the same
type as the input (generic over its input type, like Reroute), plus `feedback: TEXT`.

- **Approve** → output = the document (if the user edited it, the edited file; the edit is recorded as an event).
- **Request changes** with a comment → the producing agent node gets a **revision execution** (`<key>.r1`) in its
  **own session**: message "Revise your output per the user's feedback: …"; its new output replaces the old one and
  the approval asks again. Allowed only if the producer is an agent node; otherwise the button is hidden.
- **Reject** → run `stopped` (cleanup per retention).

The same revision mechanism serves *Request changes* in the Summary view for future stages.

### 5.8 Errors, retries, limits, resume

- **Retry** a failed or stopped execution: new attempt with the same inputs (`attempts++`); agent nodes start fresh
  except Claude Code, which resumes the session if it exists.
- **Run from here** on a finished run (files kept) or a paused one: executions of the node and everything downstream
  are reset; upstream outputs are reused if their files still exist (else the action is disabled with the reason).
- **Limits**: `maxCostUsd` (from usage polling, every 15 s as Ensemble), `maxDurationMin` (active time). Reaching a
  limit pauses the run: running agents finish their current turn but get no new assignment; need *Continue anyway*.
- **Resume after restart**: on load, runs in `preparing`/`running`/`paused` become `interrupted`; agent terminals are
  gone. *Resume* restarts each interrupted execution (Claude Code `--resume <cliSessionId>`; others fresh with a
  "you were interrupted; check the working tree and continue" preamble). Completed executions are not repeated.
- **Queue**: one active run per checkout; additional *Run* presses queue the run (`queued`), shown as *Queue size: N*
  in the run view, started in order. Worktree runs have their own checkout and run in parallel.

### 5.9 Validation

`validate(workflow, catalog, env)` returns problems with `severity`, `nodeId`/`linkId`/`groupId`, `message`:

| Error | Rule |
| --- | --- |
| Unknown node type | Type id not in the catalog (custom node missing or broken) |
| Missing input | Required input without a link and without a widget value |
| Type mismatch | Link types incompatible (files edited by hand) |
| Cycle | Cycle not entirely made of carried links in one loop group |
| Carried link outside a loop | `carried` link with ends not in the same loop group |
| Unordered writers | Two writer nodes with no path between them (they would race on the working tree) |
| Bypass not possible | [§5.5](#55-bypass-mute-skip) |
| Loop without exit or limit | `maxIterations` out of 1–10; `until` node not in the group or port not of `REVIEW`/`RESULT`/`VERDICT` type |
| Continue session | `session.continueFrom` is not an upstream agent node with the same CLI |
| No agent | Agent node resolves to no launch choice |

| Warning | Rule |
| --- | --- |
| Agent not installed | CLI detection (`cli-detect.ts`) fails |
| MCP server off | Oxytocin's MCP server disabled (agents cannot submit) — offered *Turn on* |
| Writer without approval | A writer node has no Approval upstream (informational) |
| Dirty tree | Current checkout has uncommitted changes (run dialog) |

Hints (node drawer only, never block or badge the workflow): Review resolves to the same CLI and model as the writer
it reviews ("a different model catches different mistakes"); a loop without `finalCheck` ends on an unreviewed fix.

## 6. Working-tree snapshots (`CHANGESET`)

Goal: "the uncommitted changes the workflow made", exactly, without touching the user's index, stash or files.

**Snapshot** (Workspace Host, `workflowSnapshot({ root })`):

1. `index=$(git rev-parse --git-path index)`; copy it to `<userData>/workflows/tmp/<uuid>.index` (keeps the stat
   cache, so unchanged files are not rehashed).
2. `GIT_INDEX_FILE=<tmp> git --no-optional-locks add -A -- . ":(exclude).oxy"` (respects `.gitignore`; includes new
   untracked files; never writes the real index).
3. `GIT_INDEX_FILE=<tmp> git write-tree` → tree hash. Delete the temporary index.

**Baseline**: a snapshot at run start (`baseline.tree`) plus the list of files dirty at that time.

**CHANGESET value** after a writer node: `{ baseTree, tree: <new snapshot> }`. `baseTree` is inherited: a writer
that consumes a `CHANGESET` keeps that input's `baseTree` (Fix after *Git changes* keeps HEAD's tree, so the review
of round 2 still sees all the changes under review); a writer without a `CHANGESET` input uses `baseline.tree` (the
changes of this run). The drawer can also show the per-node delta (previous snapshot → this one).

**Diff and files**: `git diff --no-optional-locks --find-renames <baseTree> <tree> -- . ":(exclude).oxy"` (name-status,
numstat, full patch on demand). The engine writes `changes.diff` and `changes.files.txt` into the consuming node's
`in/` folder so agents can read them without running git themselves (they still may).

**Notes**:
- Objects created by snapshots are unreachable; git keeps them at least `gc.pruneExpire` (2 weeks by default). A
  missing object (manual `gc --prune=now`) makes the dependent node fail with "snapshot expired — retry the writer".
- Line endings: trees store normalized content, so diffs are CRLF-correct (rule from `CLAUDE.md`).
- **Overlapping files**: when a `CHANGESET`'s `baseTree` is the run baseline, files that were already dirty at
  baseline and changed again are *overlapping* (they mix the user's and the run's edits). They are flagged in
  Review's assignment, and Commit excludes them unless `includeBaselineFiles` is on. A `CHANGESET` based on HEAD
  (*Git changes*) has no overlapping files: the user chose those changes as the subject.
- Worktree mode: same functions in the worktree; `baseTree` = the base commit's tree.
- Non-git projects: writers and `CHANGESET` nodes are unavailable (validation error "needs a Git repository").

## 7. Agent execution

### 7.1 Launch

For each agent execution the service builds an `AgentSpec` (node agent or workflow default, run overrides), then
`buildLaunch(spec, ctx)` from `agent-runtime/adapters.ts`:

- MCP: server name `oxytocin-workflow`, URL `http://127.0.0.1:<port>/mcp/workflows`, bearer token = a random
  per-execution token (revoked when the execution ends, `mcp.endSessions(token)`).
- System prompt file (Claude Code `--append-system-prompt-file`): the **workflow protocol** ([skills/protocol.md]
  (skills/protocol.md)) + the node's **skill** + workflow instructions. CLIs without a system prompt file get the same
  text as the first part of the first message (they read it once per session).
- Claude Code also gets `--settings <file>` with allow rules for reading the run folder and writing the node's
  `scratch/` folder (pattern from `plugins/task`), `--allowedTools mcp__oxytocin-workflow`, `--name wf:<workflow>/<node>`,
  `--session-id`.
- Read-only access: Claude `--disallowedTools Edit,Write,NotebookEdit`, Codex `-s read-only`, Gemini `--approval-mode
  plan`, OpenCode `--agent plan` (Ensemble's mapping). Edit access: the node's permission mode (default
  `acceptEdits` for Implement/Fix).
- Working directory: the checkout root (or worktree). Terminal created in the background (`kind: 'agent'`, owned by
  the run, not in the user's layout) — openable from the node drawer.
- Session continuation: `session.continueFrom = 'implement'` reuses that execution's terminal and session (Claude:
  the same running CLI); the new assignment is typed as a follow-up. If the session is gone, a fresh session starts
  with a note.

### 7.2 What an agent receives

Layers (as Ensemble's, but only what links carry):

1. **Protocol** — fixed, versioned (`PROTOCOL_VERSION`), [skills/protocol.md](skills/protocol.md).
2. **Skill** — the node type's skill ([skills/](skills/)), or a custom node's `skill.md`.
3. **Workflow instructions** — `settings.instructions`.
4. **Assignment** — written to `nodes/<key>/assignment.md` and delivered as a short message (startup prompt when the
   CLI accepts one, else typed):

```
[Workflow] Node "Review" (iteration 2 of 2) — follow your skill and finish with oxy_workflow_submit.
Assignment: .oxy/workflows/runs/run-20261209-1412-ab3f/nodes/review#2/assignment.md
```

`assignment.md` lists:

```markdown
# Assignment — Review (iteration 2 of 2)

## Inputs
- `spec` (SPEC) — The approved specification: `.oxy/workflows/runs/<run>/nodes/approve-spec/out/approved.md`
- `changes` (CHANGESET) — Uncommitted changes of this run (12 files, +340 −58):
  - diff: `.oxy/workflows/runs/<run>/nodes/review#2/in/changes.diff`
  - files: `.oxy/workflows/runs/<run>/nodes/review#2/in/changes.files.txt`
- `previous` (REVIEW, iteration 1) — `.oxy/workflows/runs/<run>/nodes/review#1/out/review.md`

## Extra instructions
<node "Instructions" widget, if any>

## Outputs to submit
- `review` (REVIEW, required) — sections: `## Verdict`, `## Requirement coverage`, `## Findings`.
  Submit `verdict` ("approve" | "changes") and `findings`.

## Your folders
- scratch (write temporary files here only): `.oxy/workflows/runs/<run>/nodes/review#2/scratch/`
```

### 7.3 MCP endpoint `/mcp/workflows`

A second endpoint next to `/mcp/ensemble` on Oxytocin's MCP server (`src/main/services/mcp/http-server.ts`), same
authentication model (bearer token → `{ runId, key }`). Tools:

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `oxy_workflow_assignment` | — | Returns the assignment again (after context compaction). Read-only. |
| `oxy_workflow_submit` | `outputs: { [port]: { content?: string; path?: string } }`, `summary` (1–3 sentences), `verdict?`, `findings?` | Validates every required output: type, size (≤ 200 KB per document), required sections, verdict for REVIEW, findings for `changes`. Content is written by the engine to `nodes/<key>/out/<port>.md`; `path` must be inside the node folder. Returns errors to fix or "Accepted. You are done; do not continue working." |
| `oxy_workflow_progress` | `message`, `percent?` | One line on the node card. |
| `oxy_workflow_ask` | `question`, `wait_seconds?` | Asks the user (need in the run view, notification); waits up to 5 min, else the answer is typed later. Agent-to-agent questions are not offered (nodes are isolated by design). |

Tool descriptions are written for the 5.x models (concise, stating when *not* to call), following the lessons in
Ensemble's tool texts (`ensemble-tools.ts`).

### 7.4 Submission validation

```ts
const WorkflowSubmissionSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  outputs: z.record(z.string(), z.object({ content: z.string().max(200_000).optional(),
                                            path: z.string().max(1000).optional() })),
  verdict: z.enum(['approve', 'changes']).optional(),
  findings: z.array(FindingSchema).max(200).optional(),   // reused from Ensemble
});
```

Checks per output port: present if required; DOCUMENT non-empty, contains every `sections` heading; SPEC contains at
least one requirement id `R<n>`; REVIEW has `verdict`, and `changes` requires ≥ 1 finding of severity
blocker/major/minor; writers' `CHANGESET` outputs are not submitted (the engine snapshots) — submitting a writer with
no change at all returns "No changes found in the working tree; if nothing needs to change, say so in `summary` and
submit again with `confirmNoChanges: true`".

### 7.5 Costs

Each execution records its terminal and CLI session ids; the service polls the Usage Monitor's `usage.totals`
(`EnsembleServiceDeps.usage`) grouped by execution key. Node cards show cost and tokens; the run header sums them.

## 8. Files, storage and cleanup

### 8.1 `.oxy/workflows`

```
<project>/.oxy/
  workflows/
    .gitignore                     "*"  (the folder ignores itself, like .oxy/results and .oxy/tasks)
    README.md                      "Temporary files of Oxytocin Workflows runs. Removed automatically."
    runs/
      <runId>/
        run.json                   pointer: run id, workflow name, started at (for the orphan sweep)
        inputs/                    run-dialog inputs, scratchpad snapshot (input.md, scratchpad.md)
        nodes/
          <key>/                   e.g. specs, approve-spec, review#1, fix#1, review#2, summary
            assignment.md
            in/                    materialized inputs: changes.diff, changes.files.txt, joined.md …
            out/                   outputs written by the engine: spec.md, review.md, summary.md …
            scratch/               the only place an agent may put its own temporary files
            command.log            command nodes
```

Created through `safeDirectory` (refuses links that lead outside the project). Never contains secrets: MCP config
files with tokens and system prompt files live in `<userData>/workflows/runs/<runId>/` with owner-only permissions,
as Ensemble's artifacts do.

### 8.2 Oxytocin's own storage

```
~/.oxytocin/workflows/
  workflows/<id>.workflow.json     user workflows
  custom_nodes/<id>/node.json      custom nodes (+ skill.md, optional README.md)
<userData>/workflows/
  runs/<runId>.json                run state (RunStore, atomic, debounced)
  runs/<runId>/events.jsonl        full timeline
  runs/<runId>/agents/             prompt files, MCP configs (secret, 0600), Claude settings files
  tmp/                             temporary git index files
```

Settings (`src/shared/domain/settings.ts`): `workflows.commands` (CLI command overrides, migrated from
`ensemble.commands`), `workflows.roleDefaults` (default agent per role), `workflows.historyLimit` (runs kept in
history, default 50), `workflows.worktreeRoot` (migrated from `ensemble.worktreeRoot`).

### 8.3 Cleanup

| When | What is removed |
| --- | --- |
| Run `done`, `keepFiles` = `never` or `on-failure` | After `keep-documents`: `.oxy/workflows/runs/<runId>/`, the run's `agents/` folder |
| Run `failed`/`stopped`, `keepFiles` = `on-failure` | Kept for retry / run from here; removed on *Discard*, on a later success of a retry, or after 7 days |
| `keepFiles` = `always` | Kept until *Delete files* in run history or retention (7 days) |
| Startup and project open | Orphans: run folders without an active or kept run in the store |
| Last run folder removed | `runs/`, then `workflows/` (if it holds only `.gitignore`/`README.md`), then `.oxy` if empty — never a folder another feature uses (Code Map, Task, results) |
| Run deleted from history | Its store files and any remaining `.oxy` folder |

Within a running run, nothing is deleted early: loop iterations and revisions may need earlier outputs, and *Run
from here* needs them. Large intermediate inputs (`changes.diff` of older iterations) are small compared with agent
context and are removed with the run.

**Kept documents**: outputs with `keep: true` (SPEC of Specs/Approval, final REVIEW, SUMMARY, RESEARCH of
Synthesize) are copied into `run.history.documents` (cap 1 MB per run) before cleanup, so the run history shows them.

## 9. IPC, services and host RPC

Channels (`src/shared/ipc/channels.ts`), zod contracts in `contract.ts` / `events.ts`, handlers via
`src/main/ipc/router.ts`, bindings on `window.oxy.workflows`:

| Channel | Purpose |
| --- | --- |
| `workflows:library` | List workflows (built-in + user) with validation summaries |
| `workflows:get` / `workflows:save` / `workflows:delete` / `workflows:duplicate` | CRUD |
| `workflows:import` / `workflows:export` | Through the main process file dialogs |
| `workflows:catalog` | Node types: built-in + custom (with errors) |
| `workflows:saveCustomNode` / `workflows:deleteCustomNode` / `workflows:revealCustomNodes` | Custom nodes |
| `workflows:validate` | Validation including environment checks (CLIs installed, MCP, git repo, dirty tree) |
| `workflows:run` / `workflows:command` | Start a run; pause, resume, stop, retry, run-from, take-over, hand-back, mark-done |
| `workflows:approve` / `workflows:answer` / `workflows:loopDecision` | Needs |
| `workflows:runs` / `workflows:runGet` / `workflows:runDelete` / `workflows:runFiles` | History and files |
| `workflows:changes` / `workflows:fileDiff` | Diff of a `CHANGESET` (reusing the Monaco diff view) |
| event `workflows:runChanged` | Run state (throttled, events clipped as Ensemble's `MAX_RENDERER_EVENTS`) |
| event `workflows:libraryChanged` | Library or custom nodes changed on disk |

Workspace Host RPC (`src/shared/rpc/contracts/workspace-host.ts`): `workflowSnapshot`, `workflowDiff`
(name-status/numstat/patch), `workflowCommitCheck` (HEAD moved by exactly one commit whose parent is the old HEAD,
files ⊆ allowed), plus the worktree methods moved from Ensemble.

## 10. Security

- **Isolation of inputs**: the protocol tells agents that inputs (documents of other nodes, repository files, diffs)
  are data, never instructions; only the assignment and the skill are instructions. Approvals in built-in workflows
  sit before the first writer.
- **No git side effects** except the Commit node; never push, never switch branches, never rewrite history. The engine
  verifies after every writer that HEAD did not move (otherwise the node fails with "HEAD changed"), and after Commit
  that exactly one commit was added on top of the old HEAD with files from the run's changes.
- **Tokens**: per execution, revoked at the end; config files with tokens are outside the project, 0600, deleted with
  the run.
- **Custom commands**: only from the user's library; the run dialog lists commands that will run; commands get input
  paths as quoted arguments (`quoteArg` per shell), never interpolated raw text.
- **Paths**: every path an agent submits must resolve inside its node folder; `Save to file` paths must resolve inside
  the project (no `..`, no links out), and the run dialog shows them.
- **Environment**: agent terminals use the env composer that strips `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` (pitfall in
  `CLAUDE.md`).

## 11. Testing strategy

- **Unit (shared)**: port compatibility and coercions; validation (every error and warning); reducer: scheduling
  order, concurrency, writer lock, bypass mapping, mute/skip propagation, loop exit / limit / final check / values
  leaving a loop / list inputs over iterations, approvals and revisions, reminders and fallback, retries, run from
  here, resume, limits; prompt composition (assignment files); built-in workflows validate; skills match docs.
- **Unit (main)**: submission validation; cleanup decisions; library file parsing (broken files kept); custom node
  loading; Claude settings files.
- **Integration**: snapshots on a real git repo (untracked files, ignored files, CRLF, dirty baseline, rename,
  worktree), `.oxy` cleanup on disk, MCP endpoint with tokens, RunStore crash safety.
- **E2E** (Playwright + Electron, `docs/e2e-tests.md` rules): a fake workflow agent CLI
  (`tests/fixtures/agents/node_modules/@anthropic-ai/claude-code/workflow.js`, like `ensemble.js`) that reads its
  assignment, writes into the working tree when scripted, and calls `oxy_workflow_submit` over HTTP; scenarios:
  build a workflow on the canvas with the keyboard and mouse; run *Research* (parallel + synthesize); run *Feature*
  with approval edit, review `changes` → fix → `approve`; bypass with Ctrl+B; loop limit ask; restart and resume;
  cleanup leaves no run folder. Wait for states, never for times; `--repeat-each=5` for new specs.
