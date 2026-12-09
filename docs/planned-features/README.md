# Planned features

Research and implementation briefs for future Oxytocin features. These documents describe proposals, not shipped functionality. Keep one directory per feature, with a stable descriptive name.

| Feature  | Status                                                                                        | Entry point                    |
| -------- | --------------------------------------------------------------------------------------------- | ------------------------------ |
| Code Map | Stages 00–14 implemented. Agent cost/accuracy remediation proposed; release/performance gates and paid agent evaluation remain open. | [Overview](code-map/README.md) · [Remediation plan](code-map/remediation-plan.md) |
| Workflows | **Beta implemented** (2026-12-09): Stages 01–03 merged into one experimental release (library, editor, runs, approvals, loop groups, `/mcp/workflows`); custom nodes, worktrees, queue and Ensemble removal still open — see [progress](workflows/progress.md). | [Overview](workflows/README.md) · [Design](workflows/design.md) · [Nodes](workflows/node-catalog.md) · [Plan](workflows/implementation-plan.md) |

Each feature should record the problem, inspected source revisions, decisions and alternatives, integration points, implementation steps, acceptance tests, and unresolved questions. Separate observed behavior from proposed behavior and measured results from targets. Update the source baseline before implementing an older plan.
