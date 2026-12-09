# Workflows — examples

> Part of the [Workflows plan](../README.md). The `*.workflow.json` files are the **built-in workflows** in the
> format of [design.md §4.2](../design.md#42-workflow); Stage 02/03 copies them into
> `src/shared/workflows/builtin-workflows/` and a unit test validates them against the catalog.

## Built-in workflows

### Feature — [feature.workflow.json](feature.workflow.json)

```
             ┌────────┐   ┌──────────────┐   ┌───────────┐   ╔═ Review + fix (≤2, until approve, final check) ═╗
 [Input] ───▶│ Specs  │──▶│ Approve spec │──▶│ Implement │──▶║ ┌────────┐            ┌─────┐                    ║
  brief      └────────┘   └──────┬───────┘   └─────┬─────┘   ║ │ Review │── review ─▶│ Fix │                    ║
                spec             │ approved         │ notes   ║ │        │── changes ▶│     │                    ║
                                 ├─── spec ─────────┼────────▶║ └───▲────┘            └──┬──┘                    ║
                                 │                  │         ║     └ ─ ─ carried changes ─┘                     ║
                                 │                  │         ╚═════════════════════════════╤═══════════════════╝
                                 │                  │                           changes      ▼
                                 │                  │                 ┌──────────────────┐  ┌─────────┐
                                 └──── context ─────┼────────────────▶│ Commit (bypassed)│─▶│ Summary │ ──▶ screen
                                                    └──── notes ─────────────────────────────▶│         │
                                                                                              └─────────┘
```

Default agents: workflow default Claude Code / Opus 5.5 / high; Review at effort `xhigh`; Commit on Haiku 5.5 / low;
Summary on Sonnet 5.5 / low. Commit is bypassed — the run dialog offers a switch.

### Review & fix — [review-fix.workflow.json](review-fix.workflow.json)

`Git changes (uncommitted)` + `Input (what should the changes do?)` → loop `Review ⇄ Fix` (≤ 2) → `Commit`
(bypassed) → `Summary`. For changes written by hand or by an agent outside a workflow. The `CHANGESET` is based on
HEAD, so every round reviews all uncommitted changes, including the fixes.

### Research — [research.workflow.json](research.workflow.json)

```
              ┌─▶ Research: codebase ──────┐
 [Question] ──┼─▶ Research: external docs ─┼─▶ Synthesize ─▶ Save to file (bypassed) ─▶ Show
              └─▶ Research: alternatives ──┘      ▲
              └──────────── question ─────────────┘
```

The three Research nodes are read-only and independent, so they run in parallel (`maxConcurrentAgents: 3`).
Synthesize's `reports` is a list input with three links.

### Bugfix — [bugfix.workflow.json](bugfix.workflow.json)

`Input (bug report)` → `Write tests (reproduce: must fail)` → `Implement (fix the cause)` → loop `Review ⇄ Fix`
(≤ 2; Fix continues Implement's session) → `Summary`. Replaces Ensemble's *Bugfix* template.

### Spec only — [spec-only.workflow.json](spec-only.workflow.json)

`Scratchpad` → `Input` (context) → `Specs (thorough)` → `Approve spec` → `Save to file (docs/specs/…)` → `Show`.
Shows how the Scratchpad feeds a workflow.

## Custom nodes — [custom_nodes/](custom_nodes/)

Copy a folder into `~/.oxytocin/workflows/custom_nodes/` to install it.

| Node | Executor | Ports | Use |
| --- | --- | --- | --- |
| [security-audit](custom_nodes/security-audit/) | agent, read-only, verdict | `changes`, `spec?` → `audit: REVIEW`, `changes` | Put it after Implement, or inside the review loop as a second checker (`until` can only name one node: chain *Security audit* → *Review* and loop on Review) |
| [changelog-entry](custom_nodes/changelog-entry/) | agent, edit | `changes`, `summary?` → `changes`, `entry` | Between Summary and Commit: `summary.summary → changelog.summary`, `changelog.changes → commit.changes` |
| [lint-fix](custom_nodes/lint-fix/) | command, writer | `changes` → `changes`, `result` | After Fix, before Commit |
