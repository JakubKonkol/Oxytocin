/**
 * Workflows: port types, their subtyping and the coercions a link may apply (design.md §3). Pure.
 *
 * Types are uppercase identifiers like ComfyUI's. Every type has a color token (`--wf-type-<name>` in tokens.css).
 */

export const PORT_TYPES = [
  'TEXT',
  'DOCUMENT',
  'SPEC',
  'PLAN',
  'REVIEW',
  'RESEARCH',
  'SUMMARY',
  'CHANGESET',
  'COMMIT',
  'FILES',
  'RESULT',
  'VERDICT',
  '*',
] as const;
export type PortType = (typeof PORT_TYPES)[number];

/** Document subtypes: each is a Markdown document with an expected outline. */
export const DOCUMENT_SUBTYPES: readonly PortType[] = ['SPEC', 'PLAN', 'REVIEW', 'RESEARCH', 'SUMMARY'];

export const isDocumentType = (t: PortType): boolean => t === 'DOCUMENT' || DOCUMENT_SUBTYPES.includes(t);

/** The CSS token name of a type's color (`var(--wf-type-…)`). */
export const typeColorVar = (t: PortType): string => `--wf-type-${t === '*' ? 'any' : t.toLowerCase()}`;

/** Short description of each type (tooltips, help). */
export const PORT_TYPE_INFO: Record<PortType, string> = {
  TEXT: 'Plain text',
  DOCUMENT: 'A Markdown document',
  SPEC: 'A specification with requirement ids R1…',
  PLAN: 'An ordered implementation plan',
  REVIEW: 'A review with a verdict and findings',
  RESEARCH: 'A research report with sources',
  SUMMARY: 'A summary of a run',
  CHANGESET: 'Uncommitted changes in the working tree (a snapshot)',
  COMMIT: 'A git commit',
  FILES: 'A list of project files',
  RESULT: 'The result of a command (exit code and output)',
  VERDICT: 'approve / changes (or pass / fail)',
  '*': 'Any value',
};

/** Whether `from` is the same type as `to` or one of its subtypes (SPEC ⊂ DOCUMENT). */
export function isSubtype(from: PortType, to: PortType): boolean {
  if (from === to) return true;
  return to === 'DOCUMENT' && DOCUMENT_SUBTYPES.includes(from);
}

/** The coercion a link applies, if any. */
export type Coercion = 'document-to-text' | 'text-to-document' | 'to-verdict' | 'changeset-to-files';

export type Compatibility = { ok: true; coercion?: Coercion } | { ok: false; reason: string };

/**
 * Whether an output of type `from` may feed an input of type `to` (design.md §3): same type or subtype; the listed
 * coercions; `*` on either side. Everything else is refused.
 */
export function canConnect(from: PortType, to: PortType): Compatibility {
  if (from === '*' || to === '*') return { ok: true };
  if (isSubtype(from, to)) return { ok: true };
  if (to === 'TEXT' && isDocumentType(from)) return { ok: true, coercion: 'document-to-text' };
  if (from === 'TEXT' && to === 'DOCUMENT') return { ok: true, coercion: 'text-to-document' };
  if (to === 'VERDICT' && (from === 'REVIEW' || from === 'RESULT')) return { ok: true, coercion: 'to-verdict' };
  if (from === 'CHANGESET' && to === 'FILES') return { ok: true, coercion: 'changeset-to-files' };
  return { ok: false, reason: `${from} cannot be connected to ${to}` };
}

/** A short label of a coercion for the link marker ("SPEC → TEXT"). */
export const coercionLabel = (from: PortType, to: PortType): string | null =>
  canConnect(from, to).ok && from !== to && from !== '*' && to !== '*' && !isSubtype(from, to)
    ? `${from} → ${to}`
    : null;
