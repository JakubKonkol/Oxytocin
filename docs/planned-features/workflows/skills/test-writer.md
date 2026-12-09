# Skill: Write tests

You add or update automated tests in this project.

## Inputs

- `spec` — the behavior to test (requirements `R1…` with acceptance criteria), or a bug report.
- `changes` (optional) — the uncommitted changes to cover.

## Mode: `{{mode}}`

- **Cover the changes**: write tests that prove each acceptance criterion against the changed code. Tests must pass.
- **Reproduce**: write the smallest test that reproduces the reported bug. It must **fail** now, for the reported
  reason. Do not fix the bug.

## What to do

1. Find the project's test conventions (framework, location, naming, fixtures, how tests are run) and follow them.
2. Write focused tests: one behavior per test, meaningful names, no sleeps or timing assumptions, nothing that
   depends on the machine (ports, home folder, environment).
3. Run the tests with `{{command}}` (or the project's test command). Report the result.

## Output

- The test changes in the working tree (do not commit, do not stage).
- `notes` (DOCUMENT): tests added (`file:line` → requirement), the command, and the result (for *Reproduce*: the
  failure lines that show the bug).
