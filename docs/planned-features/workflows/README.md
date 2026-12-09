# Workflows — feature plan

Date: 2026-12-09. Oxytocin base revision: `4cf887b` (0.9.19). Status: **beta implemented** (experimental; Stages 01–03, see [progress.md](progress.md) for what exists and what is open).

**Workflows** lets a user build, save and run their own multi-agent processes for the open project as a **node graph
on a canvas**, in the spirit of ComfyUI: drop predefined or custom nodes on the board, connect typed outputs to typed
inputs, choose the agent, model and effort for every agent node, and press **Run**. A built-in *Feature* workflow
turns a prompt into a specification, asks for approval, implements it, runs review ⇄ fix rounds against the
specification, optionally commits, and prints a summary.

Workflows **replaces Ensemble**. Ensemble's fixed pipelines (agent, parallel, loop, gate, command stages) become
nodes and groups on a canvas; its agent runtime (CLI adapters, background terminals, prompt delivery, live states,
cost accounting) is reused, not rewritten. See [§9](#9-replacing-ensemble).

## Documents

| Document | Contents |
| --- | --- |
| This file | Problem, vision, concepts, scope, requirements, decisions, risks, stages |
| [design.md](design.md) | Architecture, data model (schemas), port types, execution engine, loops, bypass, git snapshots, agent protocol and MCP tools, `.oxy` files and cleanup, security |
| [node-catalog.md](node-catalog.md) | Every built-in node: inputs, outputs, widgets, behavior, bypass mapping |
| [ui.md](ui.md) | Library, canvas, node anatomy, widgets, shortcuts, run view, approval dialog, summary |
| [implementation-plan.md](implementation-plan.md) | Stages 00–07 with tasks, tests and done criteria |
| [skills/](skills/) | The internal skills of the built-in agent nodes (what each node receives, does and returns) |
| [examples/](examples/) | Built-in workflows (`*.workflow.json`) and example custom nodes (`custom_nodes/`) |

How to use this plan: read `CLAUDE.md` first (the owner's rules win), then this file, then [design.md](design.md).
Implement one stage of [implementation-plan.md](implementation-plan.md) at a time. Before writing code, check that the
paths named here still exist (verified at 0.9.19); if code moved, fix the plan first in a separate `docs(workflows): …`
commit. Numbers in this plan are engineering targets, not measurements.

---

## 1. Problem

Developers who work with agents repeat the same process by hand: write a prompt, let an agent plan, read the plan,
paste it into an implementer, ask another agent to review the diff, paste the findings back, repeat, commit. Oxytocin
already automates parts of this twice, in two different ways:

- **Task** (plugin, `plugins/task`): planner → approval → implementer → optional reviewer, hand-over through files in
  `.oxy/tasks/`, skills as plain instruction files. Simple and transparent, but the process is fixed and every
  transition is manual.
- **Ensemble** (core, beta): a deterministic conductor runs a pipeline of stages (agent, parallel, loop, gate,
  command) or a lead & crew. Powerful, but the pipeline is a list edited in a form, data flow between stages is
  implicit (every agent may see every earlier result), and the user cannot see or shape *what goes where*.

Observed pain points (from the CHANGELOG of 0.9.3–0.9.13): context windows filled by implicitly forwarded results,
long lead & crew runs that cost several times a single session, and a builder that hides the flow of data. Users who
know ComfyUI expect to *see* the process as a graph and to decide exactly which output feeds which input.

## 2. Vision

> Open a project, open **Workflows**, pick *Feature*, type what you want and press **Run**. Every box on the canvas
> lights up as its agent works; you approve the specification when asked; review and fix go round until the reviewer
> is satisfied or the round limit is reached; a summary of the change appears at the end. When the process does not
> fit, drag nodes around, rewire them, swap the reviewer to Codex with high effort, bypass the approval with Ctrl+B,
> or build your own node — and save it as your own workflow.

Goals:

| ID | Goal |
| --- | --- |
| G1 | Make agent processes **explicit and inspectable**: every node states what it consumes and what it produces; nothing reaches an agent unless a link carries it. |
| G2 | **Reusable**: workflows and custom nodes are files the user keeps, duplicates, exports and shares. |
| G3 | **Agent-agnostic**: every agent node can run on Claude Code, Codex CLI, Gemini CLI, OpenCode or a custom CLI, with its own model and effort. |
| G4 | **Cheaper and more predictable than Ensemble**: fresh, minimal context per node; files instead of chat forwarding; explicit loop limits. |
| G5 | **Transparent and interruptible**: every agent runs in a real Oxytocin terminal the user can watch and take over; runs pause, resume and retry from a node. |
| G6 | **Clean**: every file an agent or the engine creates lives in `.oxy/workflows/`, and is removed when no longer needed. |

## 3. Users and scenarios

| Persona | Need |
| --- | --- |
| P1 — developer working with agents daily (primary) | Runs the same plan → implement → review loop many times a day and wants it automated without losing control. |
| P2 — process builder / team lead | Designs a process once (e.g. "spec, then security review, then implement") and reuses it on every project. |
| P3 — researcher | Fans a question out to several independent agents and gets one consolidated document. |

End-to-end scenarios the feature must support:

- **S1 — Feature.** P1 opens Workflows, chooses *Feature*, types a prompt (or connects the Scratchpad), presses Run.
  The Specs node writes `spec.md`; the run pauses at *Approve spec* showing the Markdown; P1 edits one line and
  approves; Implement changes the working tree; Review compares the uncommitted changes with the spec and requests
  changes; Fix addresses the findings; the second Review approves; Summary prints what changed. The commit node was
  bypassed, so the changes stay uncommitted. Temporary files in `.oxy/workflows/runs/<run>/` are removed.
- **S2 — Review & fix existing changes.** P1 has uncommitted changes written by hand or by another agent. The
  *Review & fix* workflow snapshots them, reviews them against an optional spec file or the prompt, fixes up to two
  rounds and summarizes.
- **S3 — Research.** P3 runs *Research* with a question; three Research nodes (codebase, external docs, alternatives)
  run in parallel read-only; Synthesize merges the three reports into one Markdown document; *Save to file* writes it
  to `docs/research/<slug>.md` (if not bypassed) and the document is shown at the end.
- **S4 — Customize.** P2 duplicates *Feature*, inserts a custom *Security audit* node between Implement and Review,
  sets Review to Codex/`gpt-5.5`/`high`, saves the workflow as *Feature (secure)*.
- **S5 — Custom node.** P2 creates a node from the generic *Agent* node: two inputs (`changes`, `spec`), one
  `DOCUMENT` output, a skill text; *Save as custom node* stores it in `custom_nodes/`; it appears in the node palette.
- **S6 — Interruption.** Oxytocin is closed in the middle of Implement. On the next start the run shows as
  *Interrupted*; P1 chooses *Resume*: Implement's agent session is resumed (Claude Code) or the node is restarted.

## 4. Concepts

| Term | Meaning |
| --- | --- |
| **Workflow** | A saved graph: nodes, links, groups, workflow settings and defaults. A JSON file `*.workflow.json`. |
| **Node type** | A definition: id, category, inputs, outputs, widgets, executor (`agent`, `builtin`, `command`), skill, bypass mapping. Built-in or custom. |
| **Node** | An instance of a node type on a canvas: position, widget values, agent selection, mode (active / bypassed / muted). |
| **Port** | A typed input or output of a node. Inputs may be single or **list** inputs (several links). |
| **Widget** | An editable parameter on a node (text, number, select, toggle, agent picker). A widget whose type is a port type can be **converted to an input** and fed by a link (ComfyUI's "convert widget to input"). |
| **Link** | A connection from an output port to an input port of a compatible type. |
| **Group** | A frame around nodes. A plain group is visual. A **loop group** repeats its nodes up to N times until an exit condition holds. |
| **Run** | One execution of a frozen copy of a workflow in a project: state of every node, values of every port, events, costs. |
| **Artifact** | A value produced by a port: text, a Markdown document (a file in `.oxy/workflows/runs/<run>/`), a git snapshot, a commit. |
| **Skill** | The internal instruction of an agent node type: what its inputs mean, what to do, what to return and in which format. |
| **Bypass** (Ctrl+B) | The node does not run; each output passes through the input named by its bypass mapping. |
| **Mute** (Ctrl+M) | The node does not run and produces nothing; nodes that require its outputs are skipped. |

## 5. Scope

In scope (all stages):

- Library of workflows: built-in (read-only, duplicable), user workflows, import/export.
- Canvas editor: add nodes (palette, search on double-click, drag from a port to filtered search), connect with type
  checking, widgets, convert widget ↔ input, groups and loop groups, bypass/mute, copy/paste, undo/redo, auto-layout,
  minimap, validation with messages on nodes.
- Built-in node catalog ([node-catalog.md](node-catalog.md)): sources (Input, Scratchpad, File, Git changes), agent
  nodes (Specs, Plan, Implement, Review, Fix, Test writer, Research, Synthesize, Summary, Commit, Agent), control
  (Approval, Loop group, Join, Route, Command), outputs (Show, Save to file, Copy to scratchpad, Notify).
- Custom nodes: declarative `node.json` + `skill.md` in `custom_nodes/`, created by hand or with *Save as custom node*.
- Engine: dependency-driven scheduling, parallel read-only nodes, serialized writers, loop groups, approvals, git
  snapshots of the working tree, retries, limits, resume after restart.
- Agent execution reusing Ensemble's runtime: background terminals, per-node launch with CLI/model/effort, startup
  prompt or paste delivery, `/mcp/workflows` endpoint with per-node tokens, Usage Monitor cost per node.
- Files: everything generated goes to `.oxy/workflows/`; cleanup policy; run history (summary, spec, final review)
  kept in Oxytocin's own storage.
- Built-in workflows: *Feature*, *Review & fix*, *Research*, *Bugfix*, *Spec only*.
- Replacing Ensemble: parity, migration of settings, removal.

Out of scope for this plan (recorded as later work in [implementation-plan.md](implementation-plan.md) §Stage 07):

- Arbitrary JavaScript in custom nodes (JS nodes come only through plugins, later).
- Dynamic fan-out (a node that spawns N parallel nodes from a list), subgraphs/components, scheduled or
  event-triggered runs, headless (non-terminal) agents, pushing to remotes, pull requests.

## 6. Functional requirements

IDs are referenced by stages and tests.

### 6.1 Library (FR-LIB)

1. FR-LIB-1 The Workflows panel lists built-in and user workflows (the same in every project), with name, description,
   last run status in the active project and a *Run* button that runs it on that project.
2. FR-LIB-2 Built-in workflows are read-only; *Duplicate* creates an editable user copy. Editing a built-in opens a
   copy automatically ("Saved as *Feature (copy)*").
3. FR-LIB-3 New, rename, delete (with confirmation), duplicate, import (`.workflow.json`), export.
4. FR-LIB-4 User workflows are stored in `~/.oxytocin/workflows/workflows/`; custom nodes in
   `~/.oxytocin/workflows/custom_nodes/`. Files edited outside Oxytocin are reloaded (watched).
5. FR-LIB-5 A workflow file that fails validation is listed with its error and never silently rewritten.
6. FR-LIB-6 The library is **global**: every project sees the same workflows and custom nodes. Workflows are not
   tied to a project; a run applies a workflow to the open project. Nothing is read from project folders.

### 6.2 Editor (FR-ED)

1. FR-ED-1 Canvas with pan, zoom, minimap, fit view, snap to grid, multi-select (box and Ctrl+click).
2. FR-ED-2 Add a node from the palette (categories + search), from double-click search, or by dropping a link from a
   port onto empty canvas (search filtered to compatible nodes, auto-connect).
3. FR-ED-3 Links connect only compatible types ([design.md §3](design.md#3-port-types)); incompatible ports dim while
   dragging; a list input accepts several links, a single input replaces its link.
4. FR-ED-4 Widgets per node type; a widget whose value type is a port type can be converted to an input and back.
5. FR-ED-5 Agent nodes show an **agent picker**: CLI / launch choice (including AI profiles and accounts from
   *AI Agents*), model, effort, permission mode; each defaults to *Workflow default*.
6. FR-ED-6 Bypass (Ctrl+B) and mute (Ctrl+M) toggle on the selection; bypass is refused with a message for a node
   whose required outputs have no bypass mapping and are linked.
7. FR-ED-7 Groups (Ctrl+G) and loop groups (*Wrap in loop*, Ctrl+L) with max iterations, exit condition, final check
   and limit behavior; carried links inside a loop group are drawn dashed.
8. FR-ED-8 Undo/redo (Ctrl+Z / Ctrl+Y), copy/paste/duplicate across workflows, delete, select all, auto-layout.
9. FR-ED-9 Continuous validation: missing required inputs, type errors, cycles outside loop groups, unordered
   writers, unknown node types (custom node missing), agents not installed. Errors block Run; warnings do not.
10. FR-ED-10 Workflow settings: name, description, default agent, general instructions for every agent node,
    workspace mode, limits, file retention.
11. FR-ED-11 Notes (canvas annotations, Markdown) that are not nodes and never run.
12. FR-ED-12 Every action is reachable with the keyboard; shortcuts apply only while the canvas has focus and are
    rebindable through the existing keybindings system.

### 6.3 Running (FR-RUN)

1. FR-RUN-1 *Run* (Ctrl+Enter) opens the run dialog: inputs marked *Ask at run*, toggles for nodes marked optional
   (e.g. *Approve spec*, *Commit*), agent overrides, workspace mode, a dirty-tree notice, estimated agent count.
2. FR-RUN-2 A run uses a frozen copy of the workflow; editing the workflow during a run does not affect it.
3. FR-RUN-3 Nodes run as soon as their inputs are available; independent read-only nodes run in parallel up to
   *Agents at the same time* (default 3); nodes that change the working tree run one at a time.
4. FR-RUN-4 The canvas shows each node's state (queued, running, waiting for you, done, failed, bypassed, skipped),
   elapsed time, cost and tokens; a selected node shows its inputs, outputs, terminal and events in a drawer.
5. FR-RUN-5 Approval nodes pause the run and show the document (rendered Markdown, editable) with *Approve*,
   *Request changes* (comment sent to the producing agent, which revises in its own session) and *Reject* (stop).
6. FR-RUN-6 Loop groups iterate up to their limit and stop early when the exit condition holds (e.g. review
   verdict = approve). At the limit: *Ask* (default: one more round / continue / stop), *Continue* or *Fail*.
7. FR-RUN-7 Stop, pause, resume; retry a failed node; *Run from here* re-runs a node and everything downstream using
   kept upstream outputs.
8. FR-RUN-8 Runs survive an app restart as *Interrupted* and can be resumed (Claude Code sessions are resumed with
   `--resume`, others restart the node).
9. FR-RUN-9 Limits per run: max cost, max duration; reaching one pauses the run with a notice.
10. FR-RUN-10 One run per checkout at a time; further runs on the same project queue (ComfyUI-like queue with
    *Queue size*), runs in separate worktrees may run in parallel.
11. FR-RUN-11 The final Summary (or any Show node) is displayed in the run view and kept in run history.
12. FR-RUN-12 Notifications and the attention system (`src/renderer/src/features/attention`) report "waiting for
    you", failures and completion, like agent terminals do.

### 6.4 Agent nodes (FR-AG)

1. FR-AG-1 Every agent node defines its agent, model and effort (or inherits the workflow default).
2. FR-AG-2 Every agent node type has an internal skill ([skills/](skills/)); the user can add instructions in the
   node's *Instructions* widget but cannot edit a built-in skill (they can copy it into a custom node).
3. FR-AG-3 An agent receives only: the workflow protocol, the node's skill, the workflow's general instructions, the
   node's extra instructions, and its inputs (as file paths and short inline values). Nothing else is forwarded.
4. FR-AG-4 Agents return outputs through `oxy_workflow_submit`; the engine validates them against the output ports
   (type, required sections, verdict) and replies with errors the agent fixes.
5. FR-AG-5 Each agent node execution runs in a fresh session unless the node is set to continue the session of an
   upstream agent node (e.g. Fix continues Implement).
6. FR-AG-6 Read-only nodes run with the CLI's read-only options (as Ensemble's `readOnly`); writer nodes may edit the
   project; no node may push, switch branches or rewrite history; only the Commit node may commit.
7. FR-AG-7 The user can open any agent's terminal, type into it (take over) and hand it back.

### 6.5 Files (FR-FS)

1. FR-FS-1 Every file generated by the engine or an agent during a run lives in `.oxy/workflows/runs/<run id>/`;
   agents are told to put scratch files in their node's `scratch/` folder, never in the project tree.
2. FR-FS-2 `.oxy/workflows/.gitignore` contains `*`; workflow files never appear as changes, in snapshots or commits.
3. FR-FS-3 Cleanup: the run folder is removed when the run ends successfully (default retention *On failure*);
   kept on failure/stop until the run is discarded, retried to success, or 7 days pass; `.oxy` itself is removed when
   empty (as Task does).
4. FR-FS-4 Before cleanup, documents of ports marked `keep` (spec, final review, summary, research report) are copied
   to the run history in Oxytocin's storage (size-capped), so a finished run stays readable.
5. FR-FS-5 Orphaned run folders (no active run) are swept at startup and on project open.
6. FR-FS-6 *Save to file* is the only way a workflow writes a document into the project tree, and only to the path
   the user set on that node.

### 6.6 Custom nodes (FR-CN)

1. FR-CN-1 A custom node is a folder `custom_nodes/<id>/` with `node.json` and, for agent nodes, `skill.md`.
2. FR-CN-2 Executors: `agent` (skill + agent defaults + access) and `command` (a shell command template with input
   file paths; output from stdout and exit code). No JavaScript.
3. FR-CN-3 *Save as custom node* on a configured generic Agent node writes such a folder and adds the node to the
   palette under *Custom*.
4. FR-CN-4 Invalid custom node files appear in the palette as broken with their error; workflows using a missing or
   broken custom node show it as a red placeholder that keeps its links and widget values.
5. FR-CN-5 Custom node ids are namespaced (`custom.<name>`); a version field lets a workflow warn when the node's
   ports changed.

## 7. Non-functional requirements

| ID | Requirement (target) |
| --- | --- |
| NFR-1 | The canvas stays responsive (60 fps pan/zoom) with 100 nodes and 150 links on the reference Windows 11 machine. |
| NFR-2 | No synchronous I/O in main after startup; git snapshots run in the Workspace Host; file watching of the library uses the existing watcher infrastructure. |
| NFR-3 | Engine overhead between a node finishing and its successor starting ≤ 1 s (excluding agent start-up). |
| NFR-4 | Run state is saved atomically after every change (debounced as `EnsembleStore` does) and never lost on crash. |
| NFR-5 | Works on Windows 11 (primary), macOS and Linux; paths in prompts use the platform's separators; CRLF-safe snapshots. |
| NFR-6 | Everything in English (UI, skills, files, logs). Colors and sizes only through CSS tokens. |
| NFR-7 | Every behavior change has unit/integration tests; user-visible features have E2E tests with the fake agent CLI. |
| NFR-8 | New dependencies MIT-compatible (`npm run licenses:check`); canvas library: `@xyflow/react` (MIT), see [design.md §2.3](design.md#23-canvas-library). |

## 8. Decisions

| # | Decision | Alternatives considered | Why |
| --- | --- | --- | --- |
| D1 | Agents run as **interactive CLIs in Oxytocin terminals**, as Ensemble does. | Headless (`claude -p`, `codex exec`) | Users can watch and take over (G5); subscription logins and per-session cost tracking already work; one runtime to maintain. Headless mode is later work. |
| D2 | Outputs are submitted through **MCP (`oxy_workflow_submit`)**, the engine writes the files. | Agents write output files; turn-end detection (Task) | Read-only agents need no write permission; validation errors go straight back to the agent; no guessing when a node is done. Turn-end + file is a fallback after reminders. |
| D3 | Data between nodes flows **only along links**, as files referenced by path. | Ensemble's implicit forwarding | G1, G4: minimal context, explicit cost. |
| D4 | **Typed ports** with a small type set and subtyping (`SPEC` ⊂ `DOCUMENT` → `TEXT`). | Untyped | Prevents nonsense links; lets the palette filter; documents the node contract (user requirement: "clearly defined inputs and outputs"). |
| D5 | Loops are **loop groups** (a frame with a limit and an exit condition) with **carried links**. | Back-edges anywhere; Loop Start/End node pairs | Visible, bounded, and the only place cycles exist; validation stays simple. |
| D6 | Uncommitted changes are a **`CHANGESET` handle**: git tree snapshots taken with a temporary index (base → current), never touching the user's index or stash. | Diff text; `git stash` | Review sees exactly the workflow's changes even on a dirty tree; snapshots are cheap and exact; commit and summary agree on the file list. |
| D7 | Runs work in the **current checkout** by default; **worktree** mode is an option (reusing Ensemble's worktree code). | Worktree by default (Ensemble) | The user's own description: Implement's output is uncommitted changes in the repository. |
| D8 | Custom nodes are **declarative** (JSON + Markdown skill, optional command). | JS nodes like ComfyUI's Python | Security and stability; JS nodes later through plugins with permissions. |
| D9 | The library is **global only**: JSON files in **`~/.oxytocin/workflows/`** (workflows as `*.workflow.json`, custom nodes in `custom_nodes/`), as ComfyUI keeps its workflows and custom nodes. No project-scoped library. *Owner decision, 2026-12-09.* | Project `.oxy/`; a tracked project folder | Workflows describe how the user works, not a project; one library serves every project; opening a repository can never add workflows or commands. Sharing goes through export/import of the JSON files. |
| D10 | Graph editor on **`@xyflow/react`** (MIT, React ≥18 peer). | litegraph.js (ComfyUI), cytoscape (Code Map Visualizer), own SVG | React components for nodes and widgets, tokens-based theming, keyboard and accessibility hooks; cytoscape is for graph visualization, not editing. Confirmed by Stage 00 spike. |
| D11 | **Bypass = Ctrl+B, mute = Ctrl+M**, canvas focus only. | Global shortcuts | Matches ComfyUI; `Ctrl+Shift+B` (toggle sidebar) and `Ctrl+Alt+B` stay untouched; plain Ctrl+letter is only taken while the canvas is focused, never in terminals. |
| D12 | The Commit node is an **agent node** with a narrow skill; the engine verifies the result (new commit on HEAD, only run files). | A deterministic git commit node | Owner's request (the agent writes a message that fits the repository's conventions); verification keeps it safe. A deterministic *Git commit* node can be added later. |
| D13 | Workflows **replaces Ensemble** in steps; Ensemble is removed once parity is reached (Stage 06). | Keep both | One concept for multi-agent work; less code. |

## 9. Replacing Ensemble

| Ensemble | Workflows |
| --- | --- |
| Agent stage | An agent node (Specs, Implement, Review… or the generic Agent node) |
| Parallel stage | Several nodes fed by the same input; a Join or a list input collects them |
| Loop stage (worker ⇄ checker) | A loop group with Review + Fix and `until: verdict = approve` |
| Gate stage | Approval node |
| Command stage with `onFail` agent | Command node → loop group with Fix (`until: exit code = 0`) |
| Advisor | Not carried over (Stage 07 may add an *Advisor* node consulted at approvals) |
| Lead & crew | **Not carried over** (owner decision, 2026-12-09). Its settings only pre-fill role defaults. |
| Templates (Feature, Bugfix, …) | Built-in workflows ([examples/](examples/)) |
| `ensemble.commands` setting | `workflows.commands` (CLI command overrides), migrated |
| `ensemble.crew` setting | Used once to pre-fill the default agent per role (Specs, Implement, Review…) in `workflows.roleDefaults`, then dropped |
| `/mcp/ensemble`, `oxy_ensemble_*` | `/mcp/workflows`, `oxy_workflow_*` |
| Worktrees, checkpoints, finish dialog | Worktree workspace mode; finish dialog (merge / squash / keep / discard) for worktree runs |
| Code Map worktree maps | Same mechanism, keyed by run id instead of task id |

Reused code (moved to a neutral `agent-runtime` module in Stage 01, behavior unchanged): `src/shared/ensemble/clis.ts`,
`src/main/services/ensemble/adapters.ts`, `prompt-delivery.ts`, `cli-detect.ts`, live-state tracking from
`ensemble-service.ts`, worktree code from `src/workspace-host/git/ensemble-git.ts`, the store pattern of
`ensemble-store.ts`, `usage.totals` from the Usage Monitor.

## 10. Risks

| Risk | Mitigation |
| --- | --- |
| Agents ignore the submit tool or submit malformed output | Validation replies with exact errors; two reminders; fallback: output file in the node folder + turn end; then the node needs the user (*Mark done* with pasted output, retry, skip). |
| A writer node edits files while the user edits too | Run dialog warns about a dirty tree; snapshots isolate the workflow's own changes; worktree mode for full isolation. |
| Reviewer too lenient (approves everything) | The Review skill is explicitly adversarial, maps every requirement ID to evidence, requires findings with file:line; *final check* review after the last fix; built-ins run Review at a higher effort, and the node drawer suggests a different model than the writer. |
| Loops burn tokens | Default 2 iterations; cost/time limits; per-node cost on the canvas; Fix continues the implementer's session only when chosen. |
| Canvas library performance / keyboard accessibility on Windows | Stage 00 spike with 100 nodes; list-based fallback view for keyboard users (as the Code Map Visualizer has). |
| Custom command nodes run arbitrary commands | They come only from the user's global library, never from a project; the run dialog lists every command that will run. |
| Prompt injection through repository content or other agents' outputs | Protocol states that inputs are data, not instructions; approvals before writers in built-ins; only Commit may commit; no push. |
| Removing Ensemble breaks users' saved tasks | Stage 06 exports each task's report and handoffs to Markdown before removal; CHANGELOG explains. |

## 11. Success metrics (targets)

- *Feature* on a mid-size change completes with ≤ 1 manual intervention besides the approval in ≥ 80 % of runs.
- Tokens per *Feature* run ≤ Ensemble's *Feature* template on the same task (measured in Stage 06, results file).
- No file of a finished successful run remains in `.oxy/workflows/runs/`.
- E2E suite for Workflows passes with `--repeat-each=5`.

## 12. Owner decisions and open questions

Decided by the owner on 2026-12-09:

| # | Question | Decision |
| --- | --- | --- |
| Q2 | Project-scoped workflows and custom nodes? | **No.** The library is global (`~/.oxytocin/workflows/`, JSON files like ComfyUI); workflows are not per project (D9, FR-LIB-6). |
| Q3 | Keep a *Lead & crew*-like node after Ensemble is removed? | **No.** |
| Q4 | Should *Commit* be on by default? | **No.** Commit is bypassed in every built-in workflow; the run dialog offers a switch. |
| Q5 | May *Commit* push? | **No.** No node pushes (FR-AG-6, Commit skill). |

Still open (the proposed default applies until decided):

| # | Question | Proposed default |
| --- | --- | --- |
| Q1 | Directory name: the request said `docs/planner-features`; the repository has `docs/planned-features`. | This plan lives in `docs/planned-features/workflows/`. |
| Q6 | Default retention of run files | *On failure* (removed after success; kept 7 days after failure/stop). |

## 13. Stages (summary)

Full detail in [implementation-plan.md](implementation-plan.md). Every stage ends in a releasable, usable state
(no feature flags; the panel carries a *Beta* badge like Code Map and Ensemble did until Stage 06).

| Stage | Content | Release |
| --- | --- | --- |
| 00 | Spikes: canvas library, git snapshots with a temporary index (Windows), submit tool with each CLI | — (results file) |
| 01 | Shared core: schemas, port types, catalog definitions, validation, pure scheduler; `agent-runtime` extracted from Ensemble | internal |
| 02 | Editor + engine for read-only nodes, Approval, Save to file; *Research* and *Spec only* run end to end | 1 (beta) |
| 03 | Working-tree nodes, `CHANGESET`, Approval, loop groups, Summary, Commit; *Feature*, *Review & fix*, *Bugfix* | 2 |
| 04 | Custom nodes (`custom_nodes/`), *Save as custom node*, Command node, Route node | 3 |
| 05 | Resilience: resume, retry / run from here, limits, worktree mode, queue, notifications, run history | 4 |
| 06 | Ensemble parity check, migration, removal of Ensemble | 5 |
| 07 | Later: plugin-contributed nodes, dynamic fan-out, subgraphs, headless agents | — |
