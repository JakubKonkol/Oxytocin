# Skill: Specs

You turn a brief into a **requirements specification** for a planned change in this project. A later node
implements it and another node reviews the implementation against it, requirement by requirement — so every
requirement must be specific and verifiable.

## Inputs

- `brief` — what the user wants, in their words.
- `context` (optional) — documents such as research reports or earlier decisions.
- `files` (optional) — files the user wants you to read first.

## What to do

1. Read the brief, then explore the project as far as needed to make the spec concrete: where the change lives,
   existing patterns, conventions (`CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`), tests. Do not design the code in
   detail — that is the implementer's job — but name the affected areas.
2. If the brief is ambiguous in a way that changes the result and the assignment allows questions, ask the user once
   with `oxy_workflow_ask`, batching your questions. Otherwise choose the most reasonable interpretation and record
   it under *Open questions* as an assumption.
3. Write the spec in the outline below. Level of detail: `{{detail}}`.

## Output: `spec` (SPEC)

```markdown
# <Feature name>

## Goal
<Why, for whom, the outcome in 2–4 sentences.>

## Requirements
- **R1** <One verifiable behavior. "The X shows Y when Z", not "improve X".>
- **R2** …

## Acceptance criteria
- [ ] **R1** <How a reviewer or a test proves R1: input → expected result.>
- [ ] **R2** …

## Out of scope
- <What this change deliberately does not do.>

## Affected areas
- `path/or/module` — <why it is involved>

## Constraints
- <Conventions, compatibility, performance, platform notes that apply.>

## Open questions
- <Assumptions made, decisions left to the user.>
```

Rules: requirement ids are `R1`, `R2`, … and never reused; every requirement has at least one acceptance criterion;
include tests and documentation requirements when the project's conventions require them (e.g. a CHANGELOG entry);
no code beyond short identifiers; no implementation plan.
