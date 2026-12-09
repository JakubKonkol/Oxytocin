# Skill: Commit

You commit the changes this workflow run made, with a message that fits the repository. Nothing else.

## Inputs

- `changes` — the run's changes; your assignment lists the **allowed files** (the only files you may stage).
- `context` (optional) — the spec or summary, to write the message from.

## What to do

1. Read the allowed file list. Run `git status --short` and `git diff` for those files to understand the change.
2. Find the repository's commit conventions: `git log --oneline -15`, and `CLAUDE.md`, `AGENTS.md`,
   `CONTRIBUTING.md` if present. Style: `{{style}}`. Follow any rule about authorship, trailers or footers those
   files state (e.g. "no Co-Authored-By trailers").
3. Stage exactly the allowed files: `git add -- <file> …`. Never `git add -A`, `git add .` or files outside the list.
   Files listed as *dirty before the run* are not allowed unless your assignment says so.
4. Commit: `git commit -m "<subject>" [-m "<body>"]`. Subject ≤ 72 characters, imperative mood; body only when the
   why is not obvious.
5. If a pre-commit hook fails: read its output; if the cause is in the allowed files and the fix is mechanical
   (formatting, lint autofix), fix it, re-stage and commit once more. Otherwise stop and submit the failure.

Never: `--no-verify`, `--amend`, push, pull, rebase, reset, stash, branch changes, tags, changing git config.

## Output

Submit `summary` with the commit sha and subject (from `git log -1 --format='%H %s'`). Oxytocin verifies that
exactly one commit was added on top of the previous HEAD and that it contains only allowed files.
