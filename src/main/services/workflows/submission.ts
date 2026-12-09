import { type Catalog, str, widgetValue } from '@shared/workflows/catalog';
import { nodeById } from '@shared/workflows/graph';
import {
  MAX_DOCUMENT_BYTES,
  type PortDef,
  type PortValue,
  type Workflow,
  type WorkflowSubmission,
  WorkflowSubmissionSchema,
} from '@shared/workflows/schema';
import { isDocumentType } from '@shared/workflows/types';

/**
 * Checks an `oxy_workflow_submit` call against the node's output ports (design.md §7.4) and turns it into port
 * values. Pure: the caller reads files named by `path` beforehand (`files`) and adds the CHANGESET/COMMIT outputs.
 */

export type SubmissionCheck =
  { ok: true; submission: WorkflowSubmission; outputs: Record<string, PortValue> } | { ok: false; errors: string[] };

/** The output ports an agent submits itself (CHANGESET and COMMIT come from the engine). */
export function submittedPorts(outputs: PortDef[]): PortDef[] {
  return outputs.filter((p) => p.type !== 'CHANGESET' && p.type !== 'COMMIT');
}

/** The ports an agent node must submit, with the generic Agent node's required headings applied. */
export function outputPortsOf(wf: Workflow, catalog: Catalog, nodeId: string): PortDef[] {
  const node = nodeById(wf, nodeId);
  const def = node ? catalog.get(node.type) : undefined;
  if (!node || !def) return [];
  if (def.id !== 'oxy.agent') return def.outputs;
  const sections = str(widgetValue(def, node.widgets, 'sections'), '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('#') ? s : `## ${s}`));
  const verdict = widgetValue(def, node.widgets, 'verdict') === true;
  return def.outputs.map((p) =>
    p.name === 'result' ? { ...p, ...(verdict ? { type: 'REVIEW' as const } : {}), sections } : p,
  );
}

/** Whether the node's result carries a verdict (Review, a custom node with `verdict`, the generic Agent's toggle). */
export function needsVerdict(wf: Workflow, catalog: Catalog, nodeId: string): boolean {
  const node = nodeById(wf, nodeId);
  const def = node ? catalog.get(node.type) : undefined;
  if (!node || def?.executor.kind !== 'agent') return false;
  if (def.id === 'oxy.agent') return widgetValue(def, node.widgets, 'verdict') === true;
  return def.executor.verdict === true || def.outputs.some((p) => p.type === 'REVIEW');
}

const hasHeading = (content: string, heading: string): boolean => {
  const want = heading.trim().replace(/\s+/g, ' ').toLowerCase();
  return content.split(/\r?\n/).some((line) => line.trim().replace(/\s+/g, ' ').toLowerCase().startsWith(want));
};

export function checkSubmission(
  raw: unknown,
  o: {
    ports: PortDef[];
    verdict: boolean;
    /** Contents of files named by `outputs.<port>.path` (already confined to the node folder by the caller). */
    files?: Record<string, string>;
    now: number;
    from: string;
  },
): SubmissionCheck {
  const parsed = WorkflowSubmissionSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'submission'}: ${i.message}`),
    };
  const s = parsed.data;
  const errors: string[] = [];
  const outputs: Record<string, PortValue> = {};
  const known = new Set(o.ports.map((p) => p.name));
  for (const name of Object.keys(s.outputs))
    if (!known.has(name)) errors.push(`Unknown output "${name}". Your outputs: ${[...known].join(', ') || 'none'}.`);
  for (const p of submittedPorts(o.ports)) {
    const given = s.outputs[p.name];
    const content = given?.content ?? (given?.path ? o.files?.[p.name] : undefined);
    if (given?.path && content === undefined) {
      errors.push(`outputs.${p.name}.path: the file must be inside your node folder and readable.`);
      continue;
    }
    if (content === undefined || !content.trim()) {
      errors.push(`outputs.${p.name} is required (${p.type}): give its "content".`);
      continue;
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_DOCUMENT_BYTES) {
      errors.push(`outputs.${p.name} is larger than ${MAX_DOCUMENT_BYTES / 1000} KB: shorten it.`);
      continue;
    }
    if (isDocumentType(p.type)) {
      const missing = (p.sections ?? []).filter((h) => !hasHeading(content, h));
      if (missing.length) errors.push(`outputs.${p.name} misses the section(s): ${missing.join(', ')}.`);
      if (p.type === 'SPEC' && !/\bR\d+\b/.test(content))
        errors.push(`outputs.${p.name} (SPEC) needs requirement ids (R1, R2, …).`);
    }
    const value: PortValue = {
      type: p.type,
      ...(p.type === 'TEXT' || p.type === 'VERDICT' ? { text: content } : { content }),
      producedAt: o.now,
      from: o.from,
    };
    if (p.type === 'REVIEW') value.meta = { verdict: s.verdict, findings: s.findings ?? [] };
    outputs[p.name] = value;
  }
  if (o.verdict) {
    if (!s.verdict) errors.push('`verdict` is required: "approve" or "changes".');
    else if (s.verdict === 'changes' && !(s.findings ?? []).some((f) => f.severity !== 'nit'))
      errors.push('A "changes" verdict needs at least one finding of severity blocker, major or minor.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, submission: s, outputs };
}
