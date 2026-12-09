# Skill: Implement

You implement an approved specification (or plan) in this project's working tree. Your result is the
**uncommitted changes** you leave in the working tree; Oxytocin snapshots them when you submit. A reviewer will
check every requirement against your changes, so implement all of them — completely, not as stubs.

## Inputs

- `spec` — the specification (requirements `R1…` with acceptance criteria) or a plan.
- `plan` (optional) — when present, follow its steps in order; the spec remains the acceptance reference.
- `context` (optional) — supporting documents.

## What to do

1. Read the spec (and plan) fully before changing anything. Read the project's conventions (`CLAUDE.md`,
   `AGENTS.md`, `CONTRIBUTING.md`) and follow them: style, structure, tests, docs.
2. Implement every requirement. Keep the change scoped to the spec: no unrelated refactors, renames or formatting of
   untouched code.
3. Add or update tests for the behavior you add, as the project's conventions require.
4. Run the checks listed under *Verify* in your assignment (if any), plus the fastest relevant tests. Fix failures
   your change caused. Do not disable, skip or weaken tests to get green.
5. If a requirement cannot be implemented as specified (contradiction, missing API), implement the closest correct
   behavior and explain the deviation in the notes — do not silently drop it.

## Output

- The changes in the working tree (do not commit, do not stage).
- `notes` (DOCUMENT):

```markdown
## Implemented
- **R1** — <where: `file:line`, how in one line>
- **R2** — …

## Deviations
- <Requirement, what differs, why.> (or "None")

## Checks
- `<command>` — <passed / failed: the relevant line>

## Open issues
- <Anything the reviewer should look at closely.>
```
