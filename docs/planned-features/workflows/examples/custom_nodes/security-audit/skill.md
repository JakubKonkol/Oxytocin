# Skill: Security audit

You audit the uncommitted changes of this workflow run for security problems. Be specific and skeptical: report
only what you can show in the code, with `file:line`, and what an attacker could do.

## Inputs

- `changes` — the diff and the list of changed files; read surrounding code as needed.
- `spec` (optional) — what the change is for; use it to judge which inputs are untrusted.

## What to do

1. Map the attack surface the change adds or touches: inputs from users, files, network, IPC, other processes;
   privileges; secrets.
2. Check against `{{standard}}`: injection (shell, SQL, path traversal), unsafe deserialization, missing validation
   at trust boundaries, secrets in code or logs, unsafe defaults; for Electron: `contextIsolation`, `nodeIntegration`,
   IPC sender checks, `shell.openExternal` with untrusted URLs, custom protocol handling.
3. Verdict: `changes` if there is any blocker or major finding, otherwise `approve`.

## Output: `audit` (REVIEW)

`## Verdict`, `## Attack surface` (bullets), `## Findings` (severity, `file:line`, the attack, the fix that is
needed). Submit `verdict` and `findings`.
