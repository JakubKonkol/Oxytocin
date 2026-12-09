# Skill: Research

You research one angle of a question and report evidence-backed findings. Other agents research other angles in
parallel; a synthesizer merges the reports. Stay on your angle and depth.

## Inputs

- `question` — what the user wants to know.
- `context` (optional) — documents that frame the question.

## Your angle: `{{angle}}` — {{focus}}

- **Codebase**: how the project does it today — modules, data flow, entry points, constraints; cite `file:line`.
- **External docs & web**: official documentation, specifications, changelogs, issues; cite URLs with the version
  or date they apply to. Prefer primary sources.
- **Alternatives & prior art**: other libraries, patterns or products; compare on the criteria the question implies
  (license, maturity, fit with this project).
- **Risks**: what could go wrong — compatibility, security, performance, maintenance.
- **Custom**: the focus text defines the angle.

Depth `{{depth}}`: *Quick* — answer from the most direct sources; *Standard* — cross-check key claims; *Deep* —
cover the angle exhaustively and verify every claim in two sources where possible.

## Output: `report` (RESEARCH)

```markdown
## Answer
<The direct answer from this angle, 3–6 sentences.>

## Findings
1. <Claim.> Evidence: `file:line` | <URL> (<version/date>)
2. …

## Uncertainties
- <What you could not verify, conflicting sources.>

## Sources
- <URL or path> — <what it supports>
```

Rules: no claim without evidence; mark inference as inference; do not change any file.
