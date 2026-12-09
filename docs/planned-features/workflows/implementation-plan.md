# Workflows — implementation plan

> Part of the [Workflows plan](README.md). Order of authority: `CLAUDE.md` → [README.md](README.md) →
> [design.md](design.md) → this file. Each stage ends in a state that builds, passes `npm run check` and the relevant
> E2E tests, and is usable on its own (no feature flags). User-visible stages get a `CHANGELOG.md` entry under
> `## [Unreleased]`. Measurements go to `docs/planned-features/workflows/results/<YYYY-MM-DD>-<topic>.md`.

| Stage | Title | Depends on | Status |
| --- | --- | --- | --- |
| 00 | Spikes | — | to do |
| 01 | Shared core and agent runtime extraction | 00 | to do |
| 02 | Editor, engine, read-only nodes, approvals (release 1, beta) | 01 | to do |
| 03 | Working tree: snapshots, writers, loops, Summary, Commit (release 2) | 02 | to do |
| 04 | Custom nodes, Command, Route (release 3) | 03 | to do |
| 05 | Resilience: resume, retry, limits, worktrees, queue, history (release 4) | 03 | to do |
| 06 | Ensemble parity, migration and removal (release 5) | 04, 05 | to do |
| 07 | Later work | 06 | proposal |

---

## Stage 00 — Spikes

**Goal**: remove the three technical unknowns before committing to the design. No product code is merged.

Tasks:

1. **Canvas library** (throwaway branch-less prototype in the scratch area, not committed): `@xyflow/react` 13 in the
   renderer with React 19.3 and dockview — 100 nodes / 150 links with widgets: pan/zoom fps on Windows 11 (reference
   machine) and Linux; custom handles with typed ids; `isValidConnection`; parent nodes as groups; keyboard focus;
   drag and drop inside a dockview panel (iframes and terminals keep `pointer-events: none` during dockview drags);
   theming exclusively through tokens; bundle size delta. Licenses of the whole dependency tree (`licenses:check`).
2. **Snapshots with a temporary index** ([design.md §6](design.md#6-working-tree-snapshots-changeset)) on Windows and
   Linux: repos of 1k / 20k / 100k files; untracked + ignored files; CRLF with `core.autocrlf=true`; a worktree;
   timing of `add -A` with a copied index vs. `read-tree HEAD`; confirm the real index and `index.lock` are untouched
   while an agent runs git concurrently.
3. **Submit tool per CLI**: with the Ensemble endpoint machinery, a `/mcp/workflows`-like endpoint answering one
   `oxy_workflow_submit` tool; check that Claude Code, Codex CLI, Gemini CLI and OpenCode (current versions) call it
   reliably with a 20 KB `content` argument, and that Claude Code's startup prompt argument (`startupPromptArgs`)
   delivers the first assignment.

Done when: `results/<date>-spikes.md` records numbers and decisions (D10 confirmed or replaced; snapshot method
chosen; CLIs that need the file fallback), and [design.md](design.md) is updated where the spikes contradict it.

## Stage 01 — Shared core and agent runtime extraction

**Goal**: everything the engine needs, pure and tested; Ensemble's runtime moved to neutral modules with no
behavior change.

Tasks:

1. Move `src/shared/ensemble/clis.ts` → `src/shared/agent-runtime/clis.ts`; `adapters.ts`, `prompt-delivery.ts`,
   `cli-detect.ts` → `src/main/services/agent-runtime/`; extract live-agent tracking (registry/heuristic states,
   `effectiveState`, MCP-seen wait) from `ensemble-service.ts` into `live-agents.ts`. Introduce `AgentSpec`
   (design §4.2); `EnsembleAgent` maps to it. Ensemble imports the new modules. ESLint import boundaries updated.
2. `src/shared/workflows/types.ts`: port types, subtype and coercion tables, `canConnect(from, to)`.
3. `schema.ts`: zod schemas of design §4 (`NodeTypeDef`, `Workflow`, `WorkflowRun`, `WorkflowSubmission`), tolerant
   parsing (`looseObject`).
4. `catalog/`: definitions of every node in [node-catalog.md](node-catalog.md) (executors may be stubs for later
   stages, flagged `availableFrom: <stage>` internally so the palette shows only implemented ones — not a feature
   flag: unimplemented nodes are simply not registered).
5. `validate.ts` with every error and warning of design §5.9; `loop.ts` (iteration expansion, carried values, values
   leaving a loop); `engine.ts` reducer covering scheduling, bypass/mute/skip, loops, approvals, revisions, reminders,
   retries, limits (effects only — no executors yet).
6. `skills/` constants generated from [skills/](skills/) (a build-free approach: the `.ts` file holds the text; a
   unit test compares it with the Markdown in `docs/`, so the docs stay the source of truth).
7. `builtin-workflows/` from [examples/](examples/).

Tests: unit tests for types, validation (one per rule), reducer (scheduling order and determinism, writer lock,
concurrency, bypass mapping and refusal, mute/skip propagation, loop: exit at iteration 1 / 2, limit with and without
final check, `onLimit` variants, list inputs over iterations, carried chain fallback to the initial value; approval:
approve / edited / request changes / reject; reminders → fallback file → waiting-user), built-in workflows validate
with zero errors and zero warnings. Ensemble's existing unit/integration/E2E tests stay green unchanged.

Done when: `npm run check` green; Ensemble E2E (`ensemble.spec.ts`, `ensemble-backend.spec.ts`) green.

## Stage 02 — Editor, engine, read-only nodes, approvals (release 1, beta)

**Goal**: users build workflows on a canvas and run the read-only ones: *Research* and *Spec only* work end to end.

Tasks:

1. **Library service** (`workflow-library.ts`): `~/.oxytocin/workflows/workflows/`; list, read (broken files listed
   with errors, never rewritten), save (atomic), delete, duplicate, import/export (main-process dialogs), watch for
   external edits (debounced, async).
2. **IPC** channels of design §9 for library, catalog, validation, runs (subset), approvals; preload bindings.
3. **Renderer**: `WorkflowsPanel` registered in `panel-registry.ts` and the + menu (`tools.ts`, *Beta* badge via
   `ui/Beta.tsx`); Library list; Canvas with `@xyflow/react`: node component with typed sockets and widgets, agent
   picker (CLIs from `CLI_INFO`, launch choices from AI Agents), links with type checks, node search (double-click,
   link drop, Ctrl+K), palette, groups, notes, bypass/mute, copy/paste, undo/redo (`editor-store.ts`, command
   pattern), auto-layout, minimap, validation footer; workflow settings dialog; keybindings with a new
   `workflowCanvasFocus` context.
4. **Engine service** (`workflow-service.ts`, `run-store.ts`, `oxy-run-files.ts`): run dialog → frozen run;
   `.oxy/workflows` layout with `.gitignore`/`README.md`; builtin executors (Input, Scratchpad — reads the UI state
   service's scratchpad text for the project, File, Join, Reroute, Show, Save to file, Copy to scratchpad, Approval);
   agent executor for **read-only** nodes (Specs, Plan, Research, Synthesize, generic Agent read-only) using the
   agent runtime; `/mcp/workflows` endpoint in `http-server.ts` with per-execution tokens and the four tools;
   submission validation; reminders and file fallback; costs via `usage.totals`.
5. **Run mode** on the canvas, node drawer (Overview, Inputs, Outputs, Terminal, Events), approval dialog with
   request-changes revisions, results view; cleanup on success (design §8.3) and startup sweep.
6. Built-in *Research* and *Spec only*; settings `workflows.commands`, `workflows.roleDefaults`,
   `workflows.historyLimit`.

Tests:
- Unit/integration: library parsing and watching; submission validation (missing port, missing section, oversized,
  path outside the node folder); `.oxy` layout and cleanup (removes only its own folders, `.oxy` only when empty, keeps
  Code Map and Task data); MCP endpoint auth (wrong token, revoked token).
- E2E (fake CLI `workflow.js`, extending the agents fixture): create a workflow from scratch with mouse and keyboard
  (add Input → Specs → Approval → Show, connect, an incompatible link refused, Ctrl+B on Approval shows bypassed and
  the run skips the dialog), save, reload the app, still there; run *Research* — three agents run in parallel
  (observed through the fake CLI's log states, not timing), Synthesize gets three reports, result shown; run *Spec
  only* with *Request changes* → revised spec → approve → file saved under `docs/specs/`; after success no
  `.oxy/workflows/runs/<id>` remains. `--repeat-each=5`.

Done when: `npm run check` green, new E2E green ×5, CHANGELOG *Added: Workflows (beta)…*, README feature list updated.

## Stage 03 — Working tree: snapshots, writers, loops, Summary, Commit (release 2)

**Goal**: *Feature*, *Review & fix* and *Bugfix* run end to end.

Tasks:

1. Workspace Host: `workflowSnapshot`, `workflowDiff`, `workflowCommitCheck` (design §6, §9), `--no-optional-locks`
   everywhere; baseline at run start; dirty-tree detection for the run dialog.
2. `CHANGESET` values, materialized `changes.diff` / `changes.files.txt`, overlapping files; HEAD-moved guard after
   writers.
3. Writer executors: Implement, Fix (incl. `session.continueFrom`), Write tests, generic Agent with edit access;
   Claude `--settings` allow rules for the run folder (pattern from `plugins/task`); the writer lock.
4. Git changes node; Review (verdict, findings, previous); Summary; Commit (allowed files, verification, hook failure
   handling).
5. Loop groups in the editor (wrap, header settings, carried links drawn dashed, validation) and in run mode
   (iteration counters, iteration list, limit dialog).
6. Kept documents → run history; Results view shows the summary; *Open changes* opens the Changes panel.
7. Built-in *Feature*, *Review & fix*, *Bugfix*.

Tests:
- Integration on real repos: snapshots (new/deleted/renamed/untracked/ignored files, CRLF, `.oxy` excluded, dirty
  baseline, overlapping), commit check (accepts one commit with allowed files; refuses amend, two commits, extra
  files, moved branch).
- Unit: loop behavior end to end in the reducer with snapshot effects; Commit bypass passes `changes`; Summary list
  inputs across iterations.
- E2E: *Feature* with the fake CLI scripted as: Specs submits a spec → user edits one requirement and approves →
  Implement writes two files → Review `changes` with one finding → Fix edits → Review `approve` → final summary shown;
  the Changes panel shows the two files; nothing committed. Second scenario: Commit switched on in the run dialog →
  one new commit with exactly the run's files (a pre-existing dirty file stays uncommitted). Third: loop limit with
  *Ask* → *Continue*. `--repeat-each=5`.

Done when: as before; CHANGELOG *Added: Feature, Review & fix and Bugfix workflows; review loops; commit node*.

## Stage 04 — Custom nodes, Command, Route (release 3)

Tasks:

1. `custom-nodes.ts`: load `~/.oxytocin/workflows/custom_nodes/<id>/node.json` + `skill.md`, validate (ids, ports,
   ≥ 1 input and output, executor), watch; broken nodes listed with errors; placeholders for missing types in
   workflows (keep links and widget values).
2. *Save as custom node* from a generic Agent node (drawer form: id, title, category, description, ports, widgets,
   defaults); *Reveal custom nodes folder*; version change warning on workflows using an older node version.
3. Command executor (built-in Command node and custom command nodes): background terminal, timeout, output capture,
   `RESULT` value, `changesFiles` writer mode; input path placeholders quoted per shell (`quoteArg`).
4. Route node and skip propagation of the branch not taken.
5. The run dialog lists commands and paths that will be executed/written.

Tests: custom node parsing (each validation error); placeholder round-trip (a workflow with a missing custom node
saves unchanged); command quoting on PowerShell/cmd/bash; Route skip propagation; E2E: install the
[security-audit](examples/custom_nodes/security-audit/) example into the test home, add it to a workflow from the
palette's *Custom* category, run it with the fake CLI; a Command node in a loop with Fix until tests pass (a fake test
command that fails once).

## Stage 05 — Resilience: resume, retry, limits, worktrees, queue, history (release 4)

Tasks:

1. Interrupted runs on startup; *Resume* (Claude `--resume`, others restart with the interruption preamble).
2. *Retry*, *Run from here*, *Mark done…* (paste or pick output), *Take over* / *Hand back*.
3. Limits (cost, duration) with pause and *Continue anyway*.
4. Worktree workspace mode using the moved Ensemble worktree code; finish dialog; Code Map worktree maps keyed by run.
5. Queue per checkout (queue panel, *Queue size*), parallel worktree runs.
6. Run history (list, open read-only, delete, `historyLimit`), retention sweep (7 days), *Keep files* settings.
7. Notifications and the attention system for waiting-user, failures, completion; status bar item.

Tests: reducer resume/retry/run-from; store crash safety (kill during write); E2E: quit the app during Implement,
restart, *Resume* completes the run; *Run from here* on Review re-runs Review and Summary only; a worktree run leaves
the main checkout untouched and *Finish → Squash* merges it; two queued runs execute in order.

## Stage 06 — Ensemble parity, migration and removal (release 5)

Tasks:

1. Parity check against [README.md §9](README.md#9-replacing-ensemble): every Ensemble template has a built-in
   workflow; measure tokens and duration of *Feature* vs. Ensemble's *Feature* template on the same three tasks
   (results file).
2. Migration on first start of the release: `ensemble.commands` → `workflows.commands`; `ensemble.worktreeRoot` →
   `workflows.worktreeRoot`; `ensemble.crew` → `workflows.roleDefaults`; each Ensemble task exported to
   `<userData>/ensemble-export/<task>.md` (brief, handoffs, report) with a one-time notice linking to the folder;
   layouts containing the `ensemble` panel open the Workflows panel instead.
3. Remove Ensemble: `src/shared/ensemble`, `src/shared/domain/ensemble.ts`, `src/main/services/ensemble`,
   `src/renderer/src/features/ensemble`, `/mcp/ensemble`, IPC channels, settings, `ensemble-git.ts` leftovers,
   E2E specs and fixtures (`ensemble.js` → replaced by `workflow.js`), docs mentions; `usage.totals` stays (used by
   Workflows); Plugin API comment in `packages/plugin-api/index.d.ts` updated (worktrees of workflow runs).
4. Remove the *Beta* badge if the owner agrees (Q-decision at this point).

Tests: migration unit tests (settings, layouts); E2E: a profile with Ensemble settings and a saved task starts,
shows the notice, and the export file exists; the full Workflows suite green.

Done when: no `ensemble` identifiers remain outside the migration code and CHANGELOG; CHANGELOG *Removed: Ensemble —
replaced by Workflows; your tasks were exported to …*.

## Stage 07 — Later work (proposals, not scheduled)

- Project-scoped library (`.oxytocin/workflows/` tracked by Git) with a trust prompt for command nodes (Q2).
- Plugin-contributed nodes: `contributes.workflowNodes` in the plugin manifest, executors in the Plugin Host with
  permissions; Plugin API minor version bump.
- Dynamic fan-out: a *Map* node that runs a subgraph per list item (e.g. one Research per sub-question).
- Subgraphs / components (collapse a selection into a reusable node with exposed ports).
- Headless agent mode (`claude -p --output-format stream-json`, `codex exec`) for cheaper batch nodes.
- An *Advisor* node and a *Lead* node (Ensemble's lead & crew as a node with delegation), if usage asks for it.
- Triggers: run a workflow on a schedule or on an event (e.g. after a git commit).
