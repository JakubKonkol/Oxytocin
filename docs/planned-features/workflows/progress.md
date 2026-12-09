# Workflows — implementation progress log

> Living log of the implementation, written so another session can continue at any point. Newest entries at the
> bottom of each section. Read [README.md](README.md), [design.md](design.md) and
> [implementation-plan.md](implementation-plan.md) first; this file records **what exists**, **what deviates from
> the plan** and **what is next**.

Started: 2026-12-09, on `main` at `952f84a` (0.9.19 + the plan).

## Scope of the first implementation (beta / experimental)

The owner asked for the feature to be implemented per the requirements and marked **experimental / beta**. The plan's
stages are large; this implementation merges Stages 01–03 into one usable beta and pulls in small parts of 04/05
where they are cheap. Ensemble stays (Stage 06 — removal — is **not** part of this work).

| Area | Plan stage | Status |
| --- | --- | --- |
| Shared core: port types, schemas, catalog, validation, engine reducer, prompts, skills, built-in workflows | 01 | done |
| Main: library (`~/.oxytocin/workflows`), run store, `.oxy/workflows` files, workflow service, `/mcp/workflows` | 02 | done |
| Workspace Host: snapshots (temporary index), diff, commit check | 03 | done |
| Renderer: panel, library, canvas (`@xyflow/react`), run mode, drawer, approval, run dialog, results | 02/03 | done (first version) |
| E2E with a fake workflow CLI | 02/03 | done: Spec only story; more stories to add |
| Custom nodes, Command, Route | 04 | later |
| Resume after restart, worktree mode, queue, limits | 05 | later (partial: interrupted runs are marked) |
| Ensemble removal | 06 | not planned in this work |

## Deviations from the plan (decisions taken while implementing)

- **No Stage 00 spike results file**: `@xyflow/react` is used as decided in D10; snapshots use the temporary index
  method of design §6 directly. Measurements on the Windows reference machine are still open.
- **Ensemble's runtime is reused in place** (imported from `src/main/services/ensemble/*`) instead of being moved to
  `agent-runtime/` first; the move belongs to Stage 06 when Ensemble is removed. The adapters gained optional
  `mcpServerName` / `tokenEnv` fields in `LaunchContext` (defaults unchanged) so Workflows can use its own server name.
- **One active run per project** in this beta (`WorkflowService.start` refuses a second one) instead of the queue of
  design §5.8: two runs writing into the same checkout would mix their changes.
- **The renderer owns the scratchpad**: the run dialog passes the scratchpad text to `workflows:run` (stored in
  `run.inputs['@scratchpad']`, read by Scratchpad nodes); *Copy to scratchpad* sends `workflows:scratchpad` back.
- **Baselines and writers**: a writer's `CHANGESET` uses the `baseTree` of its CHANGESET input, else the run baseline
  (design §6); "no changes" and the HEAD guard compare with a snapshot taken when the writer started (kept in memory:
  after a restart the check is skipped). Read-only nodes pass their CHANGESET input through to CHANGESET outputs
  (Review → Fix).
- **Library in E2E**: `<userData>/workflows-library` instead of `~/.oxytocin/workflows` when `OXYTOCIN_E2E=1`.

## Log

- 2026-12-09 — Fast-forwarded `main` to the plan commits; wrote this log.
- 2026-12-09 — Shared core in `src/shared/workflows/`: `types.ts` (port types, `canConnect`), `schema.ts` (zod, tolerant),
  `catalog.ts` (built-in nodes of Stages 02/03; Command/Route/custom nodes not registered yet), `graph.ts`,
  `validate.ts`, `engine.ts` (pure reducer: scheduling, concurrency, writer lock, bypass/mute/skip, loop groups with
  carried links, final check and limit decisions, approvals with revisions in the producer's session, reminders →
  fallback file → user, retry/skip, interruption, cost/time limits), `prompt.ts`, `skills.ts` (generated from
  `skills/*.md`), `builtin/*.workflow.json` (copies of `examples/`). Docs-sync test:
  `tests/integration/workflows-docs.test.ts`. Dependency `@xyflow/react` 13 added (MIT).
  Engine simplifications vs. design §5: a revision re-runs the producer's execution (no `.r1` key); documents are kept
  inline in the run (`PortValue.content`) and also written as files for agents; pure builtins (Input, Join, Reroute,
  Show, Notify, Approval) run inside the reducer, the others through `run-builtin` effects.
- 2026-12-09 — Workspace Host `workflow:*` RPC (`src/workspace-host/git/workflow-git.ts`): snapshot with a temporary
  index, diff files/patch, file in tree, ref tree, commit check, head. Test: `tests/integration/workflow-git.test.ts`.
- 2026-12-09 — Main: `src/main/services/workflows/` — `run-store.ts`, `oxy-run-files.ts` (`.oxy/workflows`, safe paths,
  cleanup, orphan sweep), `workflow-library.ts` (built-in + user files, watcher, import/export), `submission.ts`
  (port checks; unit-tested), `workflow-tools.ts` (`oxy_workflow_assignment/submit/progress/ask`), `workflow-service.ts`
  (effects: workspace, agents via Ensemble's adapters, delivery, submissions with snapshots, built-ins, fallback files,
  usage, cleanup). End-to-end service test with a scripted agent on a real repo:
  `tests/integration/workflow-service.test.ts` (Spec only with a revision; Feature with review ⇄ fix, HEAD guard,
  "no changes"; interruption after restart).
- 2026-12-09 — `/mcp/workflows` in `mcp-hub.ts` (`setWorkflows`, shared `runEndpointTool` with Ensemble), IPC
  `workflows:*` channels (contract/events), wiring in `src/main/index.ts` (notifications, muted terminals, flush,
  e2e hook `__oxyMain.workflows` / `workflowLibrary`).
- 2026-12-09 — Renderer `src/renderer/src/features/workflows/`: `workflows-store.ts` (library, runs, drafts with
  undo/redo per workflow, open workflow/run per project), `workflows-actions.ts` (panel opening, commands, toasts,
  `workflows:scratchpad`), `editing.ts` (pure graph edits), `run-model.ts`, `WorkflowCanvas.tsx` (`@xyflow/react`:
  node cards with typed handles, widgets and agent rows, loop groups, notes; read-only run mode with node states),
  `WorkflowEditor.tsx` (header, validation footer: local `validate` at once + `workflows:check` debounced, node search
  on double-click, `data-keycontext="workflow"` → `workflowCanvasFocus` keybindings), `WorkflowsPanel.tsx` (collapsible
  sidebar: library, runs, node palette; auto-collapsed below 760 px), `RunDialog.tsx`, `RunView.tsx` (needs bar,
  results), `NodeDrawer.tsx`, `ApprovalDialog.tsx`, `SettingsDialog.tsx`, `parts.tsx` (port values, changeset diffs
  with Monaco), `workflows.css`. Registered as panel kind `workflows` (beta tool in the + menu).
  E2E `tests/e2e/workflows.spec.ts` with the fake CLI `tests/fixtures/agents/node_modules/@anthropic-ai/claude-code/workflow.js`
  (reads the assignment file, submits every listed output with its sections; scripted per node title through
  `$FAKE_WORKFLOW_SCRIPT`).
- 2026-12-09 — Unit tests (`editing.test.ts`, `run-model.test.ts`, `workflow-library.test.ts`); E2E stories for the
  editor (new workflow, palette, node search, dragging a link, Ctrl+S, running it) and Review & fix (review ⇄ fix loop,
  changeset diff in the drawer); `--repeat-each=5` green. Status bar item (`WorkflowsStatusItem.tsx`) and needs in the
  attention badge. README feature section; plan status updated.
- 2026-12-09 — Fixes from self-review: stopped/interrupted runs continue through *Retry* / *Continue* (the engine's
  `resume` only un-pauses); copies of built-ins are named "<name> (copy)" (FR-LIB-2). E2E now also covers an agent's
  question answered from the needs bar, Stop → Retry with `--resume`, and saving an edited built-in as a copy.
- 2026-12-09 — Ctrl+Shift+J also jumps to a workflow run that waits for the user. Full E2E suite in this container:
  149/151 passed; the 2 failures (`plugins.spec.ts`: plugin view handshake, slots) fail the same way on `952f84a`
  before any Workflows code, so they are environmental here and unrelated.
- Open (beyond this beta): custom nodes and *Save as custom node* (Stage 04), Command and Route nodes, worktree runs
  and the run queue, *Run from here*, resuming interrupted runs with `--resume` (they are marked interrupted and can be
  retried), groups/loop wrapping and notes editing from the canvas (Ctrl+G / Ctrl+L), copy/paste, auto-layout, the
  list view, the project menu's *Run workflow…*, Ctrl+Shift+J jumping to workflow needs, removal of Ensemble
  (Stage 06).
