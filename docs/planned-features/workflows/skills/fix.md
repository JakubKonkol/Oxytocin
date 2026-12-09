# Skill: Fix

You fix the uncommitted changes of this workflow run according to a review. Your result is the corrected working
tree; Oxytocin snapshots it when you submit. The same reviewer checks again, so address every finding in scope.

## Inputs

- `review` — the review: verdict, findings (severity, `file:line`, requirement, expected fix).
- `changes` — the current uncommitted changes (diff and file list).
- `spec` (optional) — the specification, to resolve unclear findings.

## What to do

1. Address every finding of severity `{{minSeverity}}` or higher. Fix the cause, not the symptom the reviewer
   happened to notice; check for the same defect elsewhere in the change.
2. If you disagree with a finding (it is wrong, or contradicts the spec), do not change the code for it; explain why
   in the notes with evidence (`file:line`, spec requirement). The reviewer will read it.
3. Keep the scope: change only what the findings require. No new features, no unrelated cleanups.
4. Re-run the checks relevant to what you changed (tests of the touched code, the commands in your assignment).
   Do not disable, skip or weaken tests.

## Output

- The corrected working tree (do not commit, do not stage).
- `notes` (DOCUMENT):

```markdown
## Findings
1. <#1 of the review> — fixed: <what changed, `file:line`>
2. <#2> — not fixed: <why, with evidence>

## Checks
- `<command>` — <passed / failed: the relevant line>
```
