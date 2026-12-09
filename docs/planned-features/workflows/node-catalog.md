# Workflows — built-in node catalog

> Part of the [Workflows plan](README.md). Types are defined in [design.md §3](design.md#3-port-types); the node
> definition schema in [design.md §4.1](design.md#41-node-type-definition).

Conventions:

- **Inputs** and **outputs** list `name: TYPE` — description. `?` marks an optional input, `[]` a list input
  (several links), `⟲` an input fed by a widget that can be converted to an input.
- **Agent** nodes always have the **agent picker** (launch choice / CLI, model, effort, permission mode, each
  *Workflow default* unless set) and an **Instructions** widget (extra text for this node, appended to the
  assignment). They are not repeated in the tables below.
- **Access**: `read-only` (no edits), `edit` (changes the working tree — a *writer*), `commit`.
- **Bypass** maps outputs to inputs when the node is bypassed (Ctrl+B); `—` means the node cannot be bypassed while
  its outputs feed required inputs.
- **Stage**: the implementation stage that ships the node ([implementation-plan.md](implementation-plan.md)).

## Overview

| Category | Node | Id | Executor | Stage |
| --- | --- | --- | --- | --- |
| Input | Input | `oxy.input` | builtin | 02 |
| Input | Scratchpad | `oxy.scratchpad` | builtin | 02 |
| Input | File | `oxy.file` | builtin | 02 |
| Git | Git changes | `oxy.git-changes` | builtin | 03 |
| Agents | Specs | `oxy.specs` | agent, read-only | 02 |
| Agents | Plan | `oxy.plan` | agent, read-only | 02 |
| Agents | Implement | `oxy.implement` | agent, edit | 03 |
| Agents | Review | `oxy.review` | agent, read-only | 03 |
| Agents | Fix | `oxy.fix` | agent, edit | 03 |
| Agents | Write tests | `oxy.test-writer` | agent, edit | 03 |
| Agents | Research | `oxy.research` | agent, read-only | 02 |
| Agents | Synthesize | `oxy.synthesize` | agent, read-only | 02 |
| Agents | Summary | `oxy.summary` | agent, read-only | 03 |
| Git | Commit | `oxy.commit` | agent, commit | 03 |
| Agents | Agent (generic) | `oxy.agent` | agent | 02 (read-only) / 03 (edit) |
| Control | Approval | `oxy.approval` | builtin (user) | 02 |
| Control | Loop group | — (a group) | engine | 03 |
| Control | Join | `oxy.join` | builtin | 02 |
| Control | Reroute | `oxy.reroute` | builtin | 02 |
| Control | Command | `oxy.command` | command | 04 |
| Control | Route | `oxy.route` | builtin | 04 |
| Output | Show | `oxy.show` | builtin | 02 |
| Output | Save to file | `oxy.save-file` | builtin | 02 |
| Output | Copy to scratchpad | `oxy.to-scratchpad` | builtin | 02 |
| Output | Notify | `oxy.notify` | builtin | 05 |

---

## Input

### Input — `oxy.input`

Collects the text a workflow starts from.

| | |
| --- | --- |
| Inputs | `text: TEXT ⟲` — the prompt (widget, multiline); can be linked from Scratchpad or File · `context?: TEXT[]` — extra text blocks appended under `## Context` · `files?: FILES` — files the agents should read first |
| Outputs | `brief: TEXT` — the composed brief: text, then context blocks, then the list of files |
| Widgets | `text` (multiline) · `askAtRun` (toggle, default on in built-ins: the run dialog asks for the text, prefilled with the widget value) · `label` (the field label in the run dialog, default "What should be done?") |
| Bypass | — |
| Behavior | Writes `inputs/<node>.md`. `text` is required unless `context` is linked; a brief that is empty after composing fails at run time ("Input is empty"). |

### Scratchpad — `oxy.scratchpad`

Takes the text of the Scratchpad shown in the run's project (the shared one or the project's own, as
`scratchpadText` resolves it) at the moment the run starts.

| | |
| --- | --- |
| Inputs | `section?: TEXT ⟲` — a heading of the scratchpad (e.g. `## Next feature`); empty = the whole scratchpad |
| Outputs | `text: TEXT` — the snapshot |
| Widgets | `section` (text) · `clearAfterRun` (toggle, default off: on success the used section is removed from the scratchpad) |
| Bypass | — |
| Behavior | Snapshot saved to `inputs/scratchpad.md`; later edits of the scratchpad do not affect the run. Empty → validation error at run time. |

### File — `oxy.file`

| | |
| --- | --- |
| Inputs | `path: FILES ⟲` — one or more project-relative paths or globs (widget with a file picker) |
| Outputs | `document: DOCUMENT` — the files' contents (one file: as is; several: concatenated with headings) · `files: FILES` — the resolved paths |
| Widgets | `path` (path picker, multiple) · `snapshot` (toggle, default on: copy the content at run start; off: agents read the live file) |
| Bypass | — |
| Behavior | Refuses paths outside the project; binary files are listed, not inlined; total inline content capped at 200 KB. |

### Git changes — `oxy.git-changes`

Turns changes that already exist into a `CHANGESET`, the starting point of *Review & fix*.

| | |
| --- | --- |
| Inputs | `ref?: TEXT ⟲` — compare against this ref instead of HEAD (widget) |
| Outputs | `changes: CHANGESET` — `baseTree` = tree of HEAD (or of the merge base with `ref`), `tree` = snapshot of the working tree now |
| Widgets | `scope` (select: *Uncommitted changes* (default) · *Branch vs ref* · *Last commit*) · `ref` (text, default `main`) |
| Bypass | — |
| Behavior | Fails with "No changes to review" when the diff is empty. Excludes `.oxy`. |

---

## Agents

Every agent node follows the [workflow protocol](skills/protocol.md) and its own skill. Defaults below are the
node type's suggestions when the workflow default agent is not set.

### Specs — `oxy.specs`

Turns a brief into a requirements specification for the planned functionality. Has full read access to the project.

| | |
| --- | --- |
| Access | read-only (web fetch allowed when the brief contains links) |
| Inputs | `brief: TEXT` — what the user wants · `context?: DOCUMENT[]` — research, existing docs, earlier decisions · `files?: FILES` — files to read first |
| Outputs | `spec: SPEC` (keep) — `spec.md` with sections `## Goal`, `## Requirements` (ids `R1…`), `## Acceptance criteria`, `## Out of scope`, `## Affected areas`, `## Open questions` |
| Widgets | `detail` (select: *Concise* · *Standard* (default) · *Thorough*) · `askQuestions` (toggle, default on: may ask the user through `oxy_workflow_ask` when the brief is ambiguous) |
| Bypass | — |
| Skill | [skills/specs.md](skills/specs.md) |
| Suggested agent | Claude Code, `claude-opus-5-5`, effort `high` |

### Plan — `oxy.plan`

Optional step between spec and implementation for larger changes: an ordered, file-level plan (Task's outline).

| | |
| --- | --- |
| Access | read-only |
| Inputs | `spec: SPEC` |
| Outputs | `plan: PLAN` — `## Summary`, `## Steps` (`### [ ] 1. …` with `Files:`), `## Verification`, `## Risks` |
| Bypass | `plan` ← `spec` (a SPEC passes as the plan's input to Implement, which accepts any DOCUMENT) |
| Skill | [skills/plan.md](skills/plan.md) |

### Implement — `oxy.implement`

Implements the specification (or plan) in the working tree. Its output is the **uncommitted changes**.

| | |
| --- | --- |
| Access | edit (writer) — permission mode default *Accept edits* |
| Inputs | `spec: DOCUMENT` — the approved spec (SPEC) or a plan (PLAN) · `plan?: PLAN` — when both are linked, the plan drives the order of work and the spec is the acceptance reference · `context?: DOCUMENT[]` |
| Outputs | `changes: CHANGESET` — snapshot after the agent submits · `notes: DOCUMENT` — what was done, deviations from the spec with reasons, checks run and their results |
| Widgets | `verify` (text, optional: commands the agent must run before submitting, e.g. `npm run check`) |
| Bypass | — |
| Skill | [skills/implement.md](skills/implement.md) |
| Suggested agent | Claude Code, `claude-opus-5-5`, effort `high` |

### Review — `oxy.review`

Confronts the uncommitted changes with the specification. Assertive by design: approval must be earned with
evidence for every requirement.

| | |
| --- | --- |
| Access | read-only |
| Inputs | `changes: CHANGESET` — the uncommitted changes (from Implement, Fix or Git changes) · `spec: DOCUMENT` — the specification the changes must satisfy (in *Review & fix* it may be the brief) · `previous?: REVIEW` — the previous round's review (in a loop: a carried link from its own output), to check that earlier findings were addressed |
| Outputs | `review: REVIEW` (keep) — `review.md` with `## Verdict`, `## Requirement coverage` (table R-id → status → evidence), `## Findings` (severity, file:line, requirement, problem, expected fix), `## Notes`; `verdict` = `approve` \| `changes` · `changes: CHANGESET` — the changes this review judged, passed through (lets Fix take them inside a loop iteration) |
| Widgets | `strictness` (select: *Strict* (default: any blocker/major or unmet requirement → `changes`) · *Standard* (minor findings alone do not block)) · `focus` (text: extra areas, e.g. "security, error handling") · `runChecks` (text, optional: commands the reviewer runs read-only, e.g. `npm test`) |
| Bypass | — (bypassing Review makes a loop meaningless; validation explains) |
| Skill | [skills/review.md](skills/review.md) |
| Suggested agent | a different model or CLI than Implement where available (a drawer hint, not a warning), e.g. Codex `gpt-5.5` effort `high`; built-ins use Claude Opus 5.5 at effort `xhigh` |

### Fix — `oxy.fix`

Fixes the uncommitted changes according to a review.

| | |
| --- | --- |
| Access | edit (writer) |
| Inputs | `review: REVIEW` — the findings to address · `changes: CHANGESET` — the current changes · `spec?: DOCUMENT` — the reference when a finding is unclear |
| Outputs | `changes: CHANGESET` — snapshot after the fix · `notes: DOCUMENT` — each finding → fixed / not fixed with reason |
| Widgets | `session` (select: `new` — *New session* (default) · `continue` — *Continue the session of an upstream agent node*, e.g. Implement: sets `session.continueFrom`) · `minSeverity` (select: *All findings* · *Minor and above* (default) · *Major and above*) |
| Bypass | `changes` ← `changes` |
| Skill | [skills/fix.md](skills/fix.md) |

### Write tests — `oxy.test-writer`

Adds or updates automated tests for the specified behavior.

| | |
| --- | --- |
| Access | edit (writer) |
| Inputs | `spec: DOCUMENT` · `changes?: CHANGESET` — tests for these changes (else for the spec alone, e.g. a failing test that reproduces a bug) |
| Outputs | `changes: CHANGESET` · `notes: DOCUMENT` — tests added, how to run them, current result (`expectFailing` mode: the failure output) |
| Widgets | `mode` (select: *Cover the changes* (default) · *Reproduce (test must fail)*) · `command` (text: how to run the tests) |
| Bypass | `changes` ← `changes` |
| Skill | [skills/test-writer.md](skills/test-writer.md) |

### Research — `oxy.research`

One independent line of research. Several Research nodes fed by the same question run in parallel.

| | |
| --- | --- |
| Access | read-only (web fetch and search allowed for *External*) |
| Inputs | `question: TEXT` · `context?: DOCUMENT[]` |
| Outputs | `report: RESEARCH` — `## Answer`, `## Findings` (each with evidence: file:line or URL), `## Uncertainties`, `## Sources` |
| Widgets | `angle` (select: `codebase` *Codebase* · `external` *External docs & web* · `alternatives` *Alternatives & prior art* · `risks` *Risks* · `custom` *Custom*) · `focus` (text: the specific sub-question or angle) · `depth` (select: *Quick* · *Standard* · *Deep*) |
| Bypass | — |
| Skill | [skills/research.md](skills/research.md) |

### Synthesize — `oxy.synthesize`

Merges several documents (usually research reports) into one Markdown document.

| | |
| --- | --- |
| Access | read-only |
| Inputs | `reports: DOCUMENT[]` — two or more documents · `question?: TEXT` — what the document must answer |
| Outputs | `document: RESEARCH` (keep) |
| Widgets | `format` (select: *Report* (default) · *Decision record* · *Comparison table* · *Brief (one page)*) · `resolveConflicts` (toggle, default on: contradictions are listed and resolved with reasons, not averaged) |
| Bypass | — |
| Skill | [skills/synthesize.md](skills/synthesize.md) |

### Summary — `oxy.summary`

Summarizes what the run changed and prints it on screen (the run view opens it when the run ends).

| | |
| --- | --- |
| Access | read-only |
| Inputs | `changes: CHANGESET` · `spec?: DOCUMENT` · `reviews?: REVIEW[]` (every iteration in order) · `notes?: DOCUMENT[]` (Implement/Fix notes) · `commit?: COMMIT` |
| Outputs | `summary: SUMMARY` (keep) — `## What changed`, `## Files`, `## Requirements` (R-id → done / partial / not done), `## Review`, `## Commit`, `## Follow-ups` |
| Widgets | `audience` (select: *Me* (default, terse) · *Pull request description* · *Changelog entry*) |
| Bypass | — |
| Skill | [skills/summary.md](skills/summary.md) |
| Suggested agent | Claude Code, `claude-sonnet-5-5`, effort `low` |

### Commit — `oxy.commit`

Commits the run's changes with a message that fits the repository. Off (bypassed) by default in built-in
workflows; the run dialog has a switch.

| | |
| --- | --- |
| Access | commit (may run `git add` and `git commit` on the run's files only; never push, amend, rebase, `--no-verify`) |
| Inputs | `changes: CHANGESET` · `context?: DOCUMENT` — spec or summary to write the message from |
| Outputs | `changes: CHANGESET` — passes through (the tree is unchanged by a commit) · `commit: COMMIT` — sha, message, files |
| Widgets | `style` (select: *Follow the repository* (default: read `git log`, `CLAUDE.md`/`AGENTS.md`/`CONTRIBUTING.md`) · *Conventional Commits*) · `includeBaselineFiles` (toggle, default off: files dirty before the run are never committed unless on) |
| Bypass | `changes` ← `changes` (`commit` is absent; Summary's `commit` input is optional) |
| Behavior | The engine passes the allowed file list; after submit it runs `workflowCommitCheck` (exactly one new commit on the old HEAD, files ⊆ allowed). A failing pre-commit hook → the agent may fix the cause and retry once; otherwise the node fails with the hook output. |
| Skill | [skills/commit.md](skills/commit.md) |
| Suggested agent | Claude Code, `claude-haiku-5-5`, effort `low` |

### Agent (generic) — `oxy.agent`

A blank agent node for anything the catalog lacks, and the starting point of custom nodes (*Save as custom node*).

| | |
| --- | --- |
| Access | widget: read-only (default) or edit |
| Inputs | user-defined ports (name, type, description, optional/list) added in the node drawer; at least one. Default: `input: TEXT ⟲` |
| Outputs | user-defined; default `result: DOCUMENT`; with edit access a `changes: CHANGESET` output is added automatically |
| Widgets | `skill` (multiline: the node's own skill — what it receives, does, returns) · `access` · `sections` (required headings of the result) · `verdict` (toggle: the result is a REVIEW-like verdict) |
| Bypass | user-defined mapping (drawer) |
| Skill | the `skill` widget, after the [protocol](skills/protocol.md) |

---

## Control

### Approval — `oxy.approval`

Shows a document and asks the user to approve it. Optional: bypass with Ctrl+B or the run dialog switch.

| | |
| --- | --- |
| Inputs | `document: DOCUMENT` (any subtype) |
| Outputs | `approved: <type of the input>` — the approved (possibly edited) document · `feedback: TEXT` — the user's comments (empty when approved without comment) |
| Widgets | `title` (dialog title, default "Approve the specification") · `allowEdit` (toggle, default on) · `onReject` (select: *Stop the run* (default) · *Fail the node*) |
| Bypass | `approved` ← `document` |
| Behavior | [design.md §5.7](design.md#57-approvals-and-revisions): *Approve*, *Request changes* (revision of the producing agent node in its own session, then asks again), *Reject*. Raises attention and a notification. |

### Loop group (a group, not a node)

Repeats the nodes inside it. Created with *Wrap in loop* (Ctrl+L) on a selection, or by converting a group.

| | |
| --- | --- |
| Settings | `maxIterations` (1–10, default 2) · `until` (node in the group + port: *Review → verdict = approve*, *Command → result = pass*) · `finalCheck` (toggle, default on: after the last iteration, re-run the checking node once without fixing, so the final verdict reflects the final code) · `onLimit` (*Ask* (default) · *Continue* · *Fail*) |
| Links | Carried links (dashed) feed the next iteration: `fix.changes → review.changes`, `review.review → review.previous`, `review.review → fix.review` is a normal in-iteration link |
| Values leaving | Latest value; into list inputs every iteration's value ([design.md §5.6](design.md#56-loop-groups)) |

### Join — `oxy.join`

| | |
| --- | --- |
| Inputs | `parts: *[]` (TEXT or DOCUMENT) |
| Outputs | `document: DOCUMENT` — the parts concatenated, each under a heading with its source node title |
| Widgets | `headings` (toggle, default on) · `title` (text) |
| Bypass | — |

### Reroute — `oxy.reroute`

A dot that only redirects a link (canvas tidiness). `in: *` → `out: *` (takes the incoming type). Bypass not
applicable.

### Command — `oxy.command`

Runs a shell command in a visible background terminal (Ensemble's command stage), e.g. the test suite.

| | |
| --- | --- |
| Inputs | `after?: *` — ordering only (e.g. link `changes` so it runs after the writer) · `changes?: CHANGESET` — required when *Changes files* is on |
| Outputs | `result: RESULT` — exit code, output file, last 60 lines · `report: DOCUMENT` — the command and the relevant output, for a Fix node |
| Widgets | `command` (text, e.g. `npm test`) · `timeoutSec` (default 900) · `changesFiles` (toggle: a formatter or generator; makes the node a writer with a `changes: CHANGESET` output) |
| Bypass | `report` ← `after` when `after` is a DOCUMENT; else — |
| Behavior | Runs in the checkout root with the project's terminal environment; `result` → `VERDICT` coercion: exit 0 = `pass`. In a loop group with Fix and `until: result = pass` it replaces Ensemble's `onFail` agent. |

### Route — `oxy.route`

| | |
| --- | --- |
| Inputs | `value: *` · `verdict: VERDICT` |
| Outputs | `then: *` (when verdict is `approve`/`pass`) · `else: *` |
| Behavior | The output not taken is absent; required consumers downstream are skipped ([design.md §5.5](design.md#55-bypass-mute-skip)). |

---

## Output

### Show — `oxy.show`

| | |
| --- | --- |
| Inputs | `value: *` — a document, text, changeset, review or command result |
| Outputs | `value: *` — passes through |
| Widgets | `title` · `openWhenDone` (toggle, default on: the run view opens it at the end) |
| Behavior | Adds the value to the run's *Results* tab and to the history (documents are kept). Summary nodes are shown automatically; Show is for anything else. |

### Save to file — `oxy.save-file`

The only node that writes a document into the project tree.

| | |
| --- | --- |
| Inputs | `document: DOCUMENT` |
| Outputs | `document: DOCUMENT` — passes through · `files: FILES` — the written path |
| Widgets | `path` (default `docs/{{workflow}}/{{date}}-{{slug}}.md`; variables: `workflow`, `date`, `slug` (from the document title), `run`) · `ifExists` (*Ask* (default) · *Overwrite* · *Add a number*) |
| Bypass | `document` ← `document` |
| Behavior | A writer (ordered with other writers). The path must stay inside the project; shown in the run dialog. Optional (run dialog switch). |

### Copy to scratchpad — `oxy.to-scratchpad`

| | |
| --- | --- |
| Inputs | `text: TEXT` |
| Outputs | `text: TEXT` — passes through |
| Widgets | `mode` (*Append under a heading* (default) · *Replace*) |
| Bypass | `text` ← `text` |

### Notify — `oxy.notify`

| | |
| --- | --- |
| Inputs | `value: *` |
| Outputs | `value: *` — passes through |
| Widgets | `title` · `level` (*Info* · *Warning*) |
| Behavior | A desktop notification and attention marker on the project when reached. |

---

## Custom nodes

Custom nodes live in `~/.oxytocin/workflows/custom_nodes/<id>/` and appear under **Custom** in the palette.

```
custom_nodes/
  security-audit/
    node.json        definition (NodeTypeDef with executor kind "agent" or "command")
    skill.md         the node's skill (agent executor)
    README.md        optional; shown in the node's help popover
```

Rules: the id in `node.json` must be `custom.<folder name>`; at least one input and one output; agent executors name
`skill.md` (relative); command executors give a command template where `{{inputs.<port>}}` becomes the quoted path of
the materialized input file and `{{outputs.<port>}}` a path in the node's `out/` folder. Examples:
[examples/custom_nodes/](examples/custom_nodes/).

*Save as custom node* on a generic Agent node writes `node.json` (ports, widgets, access, agent defaults) and
`skill.md` (its `skill` widget), then replaces the generic node in the current workflow with the new type.
