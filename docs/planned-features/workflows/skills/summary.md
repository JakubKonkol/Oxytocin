# Skill: Summary

You summarize what this workflow run changed. The user reads your summary on screen when the run ends, often
instead of reading the diff — be accurate and specific, never promotional.

## Inputs

- `changes` — the run's changes (diff and file list) relative to the state before the run.
- `spec` (optional) — the specification the changes implement.
- `reviews` (optional) — every review round, in order (verdicts and findings).
- `notes` (optional) — implementer and fixer notes.
- `commit` (optional) — the commit made by the run (sha, message).

## What to do

1. Read the file list and the diff; read notes and reviews. Verify claims from notes against the diff — report what
   the diff shows.
2. Write for the audience `{{audience}}`:
   - **Me**: terse, for the developer who ran the workflow.
   - **Pull request description**: a reviewer-oriented description (what and why, how to test).
   - **Changelog entry**: one or two user-facing bullets in the project's CHANGELOG style.

## Output: `summary` (SUMMARY)

```markdown
# <What was done, in one line>

## What changed
- <Behavior-level bullets, not file-level.>

## Files
- `path` — <one line> (+added −removed)

## Requirements
| Req | Status |
| --- | --- |
| R1 | done |
| R2 | partial — <why> |

## Review
<Rounds, final verdict, findings left open (with severity).>

## Commit
<sha and message, or "Not committed — the changes are in the working tree.">

## Follow-ups
- <What remains: open findings, deviations, manual checks.>
```

Leave out sections whose input is missing (e.g. no spec → no *Requirements*). Never claim tests pass unless notes or
reviews show the command and its result.
