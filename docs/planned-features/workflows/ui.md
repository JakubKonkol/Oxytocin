# Workflows — user interface

> Part of the [Workflows plan](README.md). Visual reference: ComfyUI's graph editor (dark canvas with a dot grid,
> rounded node cards with a title bar, colored typed sockets, curved links, widgets as rows inside the node, a
> floating queue panel). All colors and sizes come from `tokens.css`; nothing below is a raw color.

## 1. Where it lives

- **+ menu → Tools → Workflows** and the command palette (*Workflows: Open*, *Workflows: Run…*) open the
  **Workflows panel** in the main workspace — a dockview panel `workflows`, singleton per project
  (`renderer: 'always'`, like Ensemble's panel; it hosts terminals in the node drawer).
- The project menu gets *Run workflow…* (quick pick of workflows → run dialog).
- A status bar item shows the active run of the current project (`▶ Feature · Review 2/2 · $0.84`), clicking it
  focuses the panel; it replaces `EnsembleStatusItem`.
- Agent terminals of a run do not appear in the user's layout; they open in the node drawer and can be *popped out*
  into a workspace tab.

## 2. Panel layout

```
┌ Workflows ── Feature ▾ ─────────────────────────────────────────────── [Beta] ─ ⚙ Settings ─ ▶ Run (Ctrl+Enter) ┐
│┌ Library ──────────┐┌ Canvas ──────────────────────────────────────────────────────────────┐┌ Queue ──────────┐│
││ Built-in          ││ · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · · ││ Queue size: 0   ││
││  ▸ Feature      ▶ ││ · ┌ Input ───────┐   ┌ Specs ─────────────────┐   ┌ Approve spec ┐ · ││ [ Run ]         ││
││  ▸ Review & fix ▶ ││ · │      brief ● ┼──▶┼● brief         spec ●  ┼──▶┼● document    │ · ││ Run options ☐   ││
││  ▸ Research     ▶ ││ · │ ┌──────────┐ │   │● context?              │   │   approved ● │ · ││  Approve spec ☑ ││
││  ▸ Bugfix       ▶ ││ · │ │ text…    │ │   │● files?                │   │   feedback ● │ · ││  Commit       ☐ ││
││  ▸ Spec only    ▶ ││ · │ └──────────┘ │   │ ◀ agent  Claude Code ▶ │   └──────────────┘ · ││ ─────────────── ││
││ Mine              ││ · │ ask at run ☑ │   │ ◀ model  opus-5-5    ▶ │                    · ││ History         ││
││  ▸ Feature (secure)│ · └──────────────┘   │ ◀ effort high        ▶ │                    · ││  ✓ Feature 14:12││
││ + New  ⇪ Import   ││ ·                    │ ◀ detail standard    ▶ │                    · ││  ✗ Research 11:0││
││                   ││ ·                    │ instructions…          │                    · ││                 ││
││ Node palette ▾    ││ ·                    └────────────────────────┘          ┌─minimap─┐ ││                 ││
││  Input  Agents …  ││ ·                                                         └─────────┘ ││                 ││
│└───────────────────┘└───────────────────────────────────────────────────────────────────────┘└─────────────────┘│
│ ⚠ 0 errors · 1 warning: Claude Code: MCP server is off — Turn on                       zoom 85 %  ⤢ fit  ▦ grid │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Library** (collapsible, left): built-in and user workflows, *New*, *Import*; per item: *Run*, *Duplicate*,
  *Rename*, *Export*, *Delete*. Below: the **node palette** by category (Input, Agents, Control, Git, Output, Custom)
  with drag-to-canvas; custom nodes with errors show a red dot and the error on hover.
- **Canvas** (center): the graph. The header shows the workflow name (rename inline), unsaved marker, *Settings*
  (workflow settings dialog) and **Run**.
- **Queue** (right, collapsible, ComfyUI-like): queue size, *Run*, run options (optional nodes as switches),
  history of runs of this project (status, workflow, time, cost) — clicking a run opens it in run mode.
- **Footer**: validation summary (click → jump to the node), zoom, fit, grid toggle.

## 3. Node anatomy

```
 ┌─────────────────────────────────────────────┐   title bar: status dot · title · type badge (if renamed)
 │ ● Review                       ⓘ  ⋯         │   ⓘ: help (description, ports, skill summary) · ⋯: menu
 ├─────────────────────────────────────────────┤
 │● changes  CHANGESET        review  REVIEW ●│   input sockets left, output sockets right;
 │● spec     DOCUMENT        changes CHANGESET●│   socket color = type token; label + type on hover
 │○ previous REVIEW (optional)                 │   hollow socket = optional input; ◆ = list input
 ├─────────────────────────────────────────────┤
 │ ◀ agent     Claude Code               ▶    │   agent picker (inherit shows "Workflow default · Claude Code")
 │ ◀ model     claude-opus-5-5           ▶    │
 │ ◀ effort    xhigh                     ▶    │
 │ ◀ strictness  strict                  ▶    │   widgets: arrows step through options, click opens a list
 │ focus  security, error handling             │
 │ instructions…                               │   multiline widgets expand
 └─────────────────────────────────────────────┘
```

- Accent stripe on the left in the node type's color (palette names, `--project-N` tokens).
- **Bypassed**: translucent with a violet overlay token and a *Bypassed* tag; links through it are drawn from the
  mapped input to the output (dashed). **Muted**: greyed, *Muted* tag.
- **Errors**: red outline, the first message under the title; hover lists all.
- Widget converted to input: the row turns into a socket row (`● text TEXT ⟲`); right-click → *Convert to widget*.
- Collapsed node (double-click the title bar): one line with title and status.
- Sizes and fonts from tokens; minimum node width 240 px at 100 % zoom; text never below 11 px.

## 4. Links and groups

- Bezier links in the source type's color; selected links are thicker; hovering a link shows `from → to` and the
  coercion marker (e.g. `SPEC → TEXT`).
- Dragging from a socket dims incompatible sockets; dropping on empty canvas opens the node search filtered to nodes
  with a compatible port and connects the first compatible port.
- A single input with a link: dragging a new link onto it replaces the old one; list inputs show a `◆` and a count.
- **Groups**: frames with a title bar, color, move their nodes. **Loop groups** have a header:

```
╔═ ⟳ Review + fix ── up to [2] × · until [Review ▾].[verdict] = approve · ☑ final check · at limit [Ask ▾] ═╗
║   ┌ Review ┐ ─ review ─▶ ┌ Fix ┐                                                                        ║
║   └───▲────┘ ─ changes ▶ └──┬──┘                                                                        ║
║       └ ─ ─ ─ ─ carried ─ ─ ┘   (dashed, with a ⟳ marker)                                                ║
╚═══════════════════════════════════════════════════════════════════════════════════════════════ 2 / 2 ═╝
```

- **Notes**: sticky-note rectangles with Markdown, no sockets.

## 5. Adding nodes

| Way | Behavior |
| --- | --- |
| Palette | Drag a node type onto the canvas, or click to add at the canvas center |
| Double-click on empty canvas | Search box at the cursor (fuzzy over title, category, description, port types: typing `REVIEW` lists nodes with REVIEW ports) |
| Drop a link on empty canvas | The same search, filtered to compatible nodes; auto-connects |
| Right-click canvas | *Add node ▸ category ▸ node*, *Add note*, *Add group*, *Paste* |
| Right-click node | *Bypass*, *Mute*, *Duplicate*, *Convert widget to input ▸*, *Wrap in loop*, *Save as custom node* (generic Agent), *Help*, *Delete* |

## 6. Keyboard shortcuts (canvas focus only)

All registered in `src/renderer/src/lib/keybindings.ts` with `when: ['workflowCanvasFocus']`, listed in
*Keyboard shortcuts* and rebindable. They never apply in terminals, editors or the node drawer's text fields.

| Shortcut (Windows/Linux · macOS) | Command | Notes |
| --- | --- | --- |
| **Ctrl+B** · Cmd+B | `workflows.toggleBypass` | ComfyUI's bypass; selection |
| Ctrl+M · Ctrl+M | `workflows.toggleMute` | Selection; on macOS Cmd+M stays the system "minimize" |
| Ctrl+Enter · Cmd+Enter | `workflows.run` | Opens the run dialog (Shift adds to the queue without the dialog when no input is asked) |
| Ctrl+S · Cmd+S | `workflows.save` | |
| Ctrl+Z / Ctrl+Y (Ctrl+Shift+Z) · Cmd+Z / Cmd+Shift+Z | `workflows.undo` / `workflows.redo` | |
| Ctrl+C / Ctrl+V / Ctrl+D | copy / paste / duplicate | Paste keeps internal links; Ctrl+Shift+V also keeps links from outside the selection |
| Ctrl+A | select all | |
| Delete / Backspace | delete selection | |
| Ctrl+G | group selection | |
| Ctrl+L | wrap selection in a loop group | |
| Space (hold) + drag, middle drag | pan | |
| Ctrl+wheel, `+` / `-` | zoom | |
| `.` | fit view (selection if any) | |
| Tab / Shift+Tab | next / previous node; Enter opens its drawer; arrow keys move it by one grid step | keyboard editing |
| Ctrl+K | node search at the canvas center | like double-click |
| Alt+L | auto-layout | |
| F1 | help for the selected node | |

Conflicts checked: `Ctrl+Shift+B` (toggle sidebar) and `Ctrl+Alt+B` (secondary sidebar) remain global; `Ctrl+Shift+Enter`
(maximize panel) is unaffected.

## 7. Workflow settings dialog

Tabs: **General** (name, description), **Agents** (default agent picker; role defaults from `workflows.roleDefaults`
with *Apply to nodes*), **Instructions** (general instructions for every agent node, Markdown editor), **Run**
(workspace: *Current checkout* / *New worktree* + base ref; agents at the same time; max cost; max duration; keep
files: *Never* / *On failure* / *Always*).

## 8. Run dialog

```
┌ Run "Feature" in Oxytocin ─────────────────────────────────────────────────────┐
│ What should be built?                                                          │
│ ┌────────────────────────────────────────────────────────────────────────────┐ │
│ │ Add an "Export as CSV" button to the Usage Monitor dashboard …             │ │
│ └────────────────────────────────────────────────────────────────────────────┘ │
│   ⧉ Insert from scratchpad                                                     │
│ Steps                                                                          │
│   ☑ Approve spec        ☐ Commit                                               │
│ Agents                                    (from the workflow; change for this run)│
│   Specs      Claude Code · opus-5-5 · high                         ✎           │
│   Implement  Claude Code · opus-5-5 · high                         ✎           │
│   Review     Claude Code · opus-5-5 · xhigh                        ✎           │
│   Fix        Claude Code · opus-5-5 · high                         ✎           │
│   Summary    Claude Code · sonnet-5-5 · low                        ✎           │
│ Workspace   ● Current checkout (main)   ○ New worktree                          │
│ ⚠ 3 files have uncommitted changes. The run reviews and commits only its own   │
│   changes; files it touches again are marked as overlapping.                   │
│ Up to 7 agent sessions · limits: none                                          │
│                                                        [ Cancel ]  [ ▶ Run ]   │
└────────────────────────────────────────────────────────────────────────────────┘
```

Commands that will run (Command nodes, custom command nodes) and paths *Save to file* will write are listed under
*Steps* with their full text.

## 9. Run mode

When a run is open, the canvas switches to **run mode** (editing disabled, a banner *Viewing run 14:12 — Edit
workflow* returns to the editor):

```
 ┌ Specs ─────────── ✓ 2m 10s · $0.21 ┐  ┌ Approve spec ─ ⏸ waiting for you ┐  ┌ Implement ────────── ◌ queued ┐
 │ ● done · spec.md (R1–R6)            │  │ [ Review the specification ]     │  │                               │
 └─────────────────────────────────────┘  └──────────────────────────────────┘  └───────────────────────────────┘
```

| State | Look |
| --- | --- |
| pending / queued | grey status dot, "queued" |
| starting / running | animated accent border, live agent state (working / idle / waiting), progress line from `oxy_workflow_progress`, elapsed time |
| waiting-user | amber border, action button on the node, attention badge on the project |
| done | green check, outcome (`approve`, `3 findings`, `12 files +340 −58`), cost and tokens |
| failed | red border, error, *Retry* |
| bypassed / muted / skipped | as in the editor, with the reason for *skipped* |

Links that carried a value are solid; links not yet used are faint. Loop groups show `iteration 2 / 2` and a stack
indicator on their nodes (click → the iteration list).

**Run header**: status, elapsed, cost, *Pause* / *Resume*, *Stop*, *Open files* (the run folder), and for worktree
runs *Finish…* (merge / squash / keep / discard — Ensemble's finish dialog).

## 10. Node drawer

Selecting a node in run mode opens a drawer at the bottom (resizable), with tabs:

- **Overview** — status, agent (CLI, model, effort), session, attempts, cost; actions: *Open terminal*, *Take over* /
  *Hand back*, *Remind*, *Retry*, *Run from here*, *Mark done…*, *Bypass and continue*.
- **Inputs** — each input port: type, source node, value (rendered Markdown, the `CHANGESET` file list with a diff
  viewer reusing Monaco, text).
- **Outputs** — each output port, same rendering; REVIEW shows the verdict badge and a findings table with
  clickable `file:line`.
- **Terminal** — the agent's live `TerminalView`.
- **Events** — the node's timeline (assigned, delivered, submitted, validation errors returned, reminders).
- **Iterations** — for nodes in loop groups and revised nodes.

## 11. Approval dialog

```
┌ Approve the specification — Feature · 14:12 ─────────────────────────────────────────────┐
│ [ Preview | Edit ]                                                        R1–R6 · 1.8 KB │
│ ┌──────────────────────────────────────────────────────────────────────────────────────┐ │
│ │ # Export as CSV                                                                      │ │
│ │ ## Goal …                                                                            │ │
│ │ ## Requirements                                                                      │ │
│ │ - **R1** The Usage Monitor dashboard shows an "Export as CSV" button …               │ │
│ └──────────────────────────────────────────────────────────────────────────────────────┘ │
│ Comment (sent with "Request changes")                                                    │
│ ┌──────────────────────────────────────────────────────────────────────────────────────┐ │
│ └──────────────────────────────────────────────────────────────────────────────────────┘ │
│ [ Reject ]                                        [ Request changes ]  [ ✓ Approve ]     │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

Opens from the node, the run header, the needs inbox and the notification. *Edit* uses Monaco (Markdown); an edited
document is marked *edited by you* in the run's events and passed on as the approved version. The dialog is
non-modal (the user can browse the code meanwhile).

## 12. Results and summary

At the end of a run the **Results** view opens (if any Show or Summary node has *open when done*): the summary
rendered as Markdown with links to files (open in the editor / diff), the final verdict, cost and duration, and
actions *Copy*, *Copy to scratchpad*, *Save to file…*, *Open changes* (the Changes panel). The run history keeps it
after the run's files are cleaned up.

## 13. Accessibility

- The canvas has a **list view** toggle (as the Code Map Visualizer has): nodes as a tree in topological order with
  their ports and links as text; every edit (add, connect, bypass) is possible from it.
- Focus rings use tokens; status is never conveyed by color alone (icons and text accompany every state).
- All dialogs are keyboard-operable; the approval dialog's buttons have mnemonics (Alt+A approve, Alt+R request
  changes).
