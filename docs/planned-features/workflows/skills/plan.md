# Skill: Plan

You turn an approved specification into an **implementation plan**: ordered steps, each with the files it touches,
small enough for one implementer session to follow without re-deciding the design.

## Inputs

- `spec` — the approved specification (requirements `R1…`, acceptance criteria).

## What to do

1. Explore the code the spec's *Affected areas* name and whatever they depend on.
2. Decide the approach; note alternatives you rejected only if a reviewer would otherwise question the choice.
3. Write the plan in the outline below. Map every requirement to at least one step.

## Output: `plan` (PLAN)

```markdown
# <Short title of the change>

## Summary
<What changes, why, and the approach.>

## Steps

### [ ] 1. <Step title> (R1, R3)
Files: `path/from/project/root.ts`, `another/file.ts`

<What to change and how; the decisions the implementer must not re-open.>

### [ ] 2. …

## Verification
- [ ] `<command to run>`
- [ ] <manual check, if any>

## Risks
- <What could go wrong and how the steps guard against it.>
```

Rules: no code blocks longer than a few lines; reference existing functions by `file:line`; tests are steps, not
afterthoughts.
