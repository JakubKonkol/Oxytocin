# Workflows — internal skills

> Part of the [Workflows plan](../README.md). These texts ship with Oxytocin as string constants in
> `src/shared/workflows/skills/` (a unit test checks that they match these files). Built-in skills are read-only in
> the app; a user who wants a variant copies one into a custom node's `skill.md`.

An agent node's system prompt is composed of: [protocol.md](protocol.md) (fixed, versioned) → the node's skill →
the workflow's general instructions. The assignment (inputs, outputs, folders) arrives as `assignment.md`
([design.md §7.2](../design.md#72-what-an-agent-receives)). `{{…}}` placeholders are filled by the engine.

| Skill | Node | Receives | Returns |
| --- | --- | --- | --- |
| [protocol.md](protocol.md) | every agent node | — | — |
| [specs.md](specs.md) | Specs | brief, context, files | SPEC |
| [plan.md](plan.md) | Plan | SPEC | PLAN |
| [implement.md](implement.md) | Implement | SPEC/PLAN, context | changes in the working tree + notes |
| [review.md](review.md) | Review | CHANGESET, SPEC, previous REVIEW | REVIEW with verdict and findings |
| [fix.md](fix.md) | Fix | REVIEW, CHANGESET, SPEC | changes in the working tree + notes |
| [test-writer.md](test-writer.md) | Write tests | SPEC, CHANGESET | test changes + notes |
| [research.md](research.md) | Research | question, context | RESEARCH |
| [synthesize.md](synthesize.md) | Synthesize | several documents, question | RESEARCH |
| [summary.md](summary.md) | Summary | CHANGESET, SPEC, REVIEWs, notes, COMMIT | SUMMARY |
| [commit.md](commit.md) | Commit | CHANGESET, context | a commit (COMMIT) |

Writing rules for skills (they are prompts for the 5.x models): state the role and the contract plainly; say what
*not* to do only where models are known to drift (scope creep, praise in reviews, pasting code into documents);
prefer an output outline over prose; keep each skill under ~120 lines.
