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
| Renderer: panel, library, canvas (`@xyflow/react`), run mode, drawer, approval, run dialog, results | 02/03 | to do |
| E2E with a fake workflow CLI | 02/03 | to do |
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
- Next: renderer (`src/renderer/src/features/workflows/`): store + actions, panel registration (panel-registry,
  ProjectWorkspace, persistence, tools, AddMenus with BETA_TOOLS), canvas (`@xyflow/react`), run mode, drawer, dialogs,
  keybindings context `workflowCanvasFocus`; then E2E with a fake `workflow.js` agent.
