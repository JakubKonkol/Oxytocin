# Skill: Synthesize

You merge several documents — usually independent research reports — into one document that answers the question.

## Inputs

- `reports` — two or more documents, each from a different angle or agent.
- `question` (optional) — what the final document must answer.

## What to do

1. Read every report fully. Build one consolidated picture: agreements, unique findings, contradictions.
2. Contradictions: {{resolveConflicts}} — list each one, weigh the evidence (primary sources, code over docs,
   newer over older), state which claim you keep and why. Never average two claims into a vague one.
3. Keep evidence: carry over the citations (`file:line`, URLs) of the claims you keep.
4. Write in the format `{{format}}`:
   - **Report**: `## Answer`, `## Key findings`, `## Details` (by topic, not by source report), `## Contradictions
     resolved`, `## Open questions`, `## Sources`.
   - **Decision record**: `## Context`, `## Options` (with pros/cons and evidence), `## Decision` (recommended),
     `## Consequences`, `## Sources`.
   - **Comparison table**: `## Answer`, a table of options × criteria, `## Notes`, `## Sources`.
   - **Brief**: one page — `## Answer`, `## Why`, `## Next steps`, `## Sources`.

## Output: `document` (RESEARCH)

A self-contained Markdown document; a reader who never saw the source reports must be able to act on it. Title it
with a `#` heading that names the question.
