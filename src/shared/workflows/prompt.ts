import { type Catalog, widgetLabel } from './catalog';
import type { NodeTypeDef, PortDef, Workflow, WorkflowNode } from './schema';
import { BUILTIN_SKILLS, type BuiltinSkillId } from './skills';

/** Prompt composition for agent nodes (design.md §7.2). Pure: paths come from the service. */

const fill = (text: string, vars: Record<string, string>): string =>
  text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name: string) => (name in vars ? vars[name]! : m));

/** The skill text of an agent node (built-in skill id, the generic Agent's widget, or a custom node's text). */
export function skillText(def: NodeTypeDef, node: WorkflowNode): string {
  if (def.executor.kind !== 'agent') return '';
  if (def.id === 'oxy.agent') {
    const s = node.widgets['skill'];
    return `# Skill: ${node.title || 'Agent'}\n\n${typeof s === 'string' ? s : ''}`;
  }
  const skill = def.executor.skill;
  return skill in BUILTIN_SKILLS ? BUILTIN_SKILLS[skill as BuiltinSkillId] : skill;
}

export interface SystemPromptOptions {
  workflow: Workflow;
  node: WorkflowNode;
  catalog: Catalog;
  assignmentPath: string;
  scratchPath: string;
}

/** Layers 1–3: the protocol, the node's skill (with its widget values) and the workflow's general instructions. */
export function systemPromptText(o: SystemPromptOptions): string {
  const def = o.catalog.get(o.node.type);
  if (!def) return '';
  const nodeTitle = o.node.title || def.title;
  const protocol = fill(BUILTIN_SKILLS.protocol, {
    nodeTitle,
    workflowName: o.workflow.name,
    assignmentPath: o.assignmentPath,
    scratchPath: o.scratchPath,
  });
  const vars: Record<string, string> = {};
  for (const w of def.widgets) vars[w.name] = widgetLabel(def, o.node.widgets, w.name);
  const parts = [protocol, fill(skillText(def, o.node), vars)];
  const general = o.workflow.settings.instructions.trim();
  if (general) parts.push(`# Instructions for every node of this workflow\n\n${general}`);
  return parts.join('\n\n---\n\n');
}

export interface AssignmentItem {
  /** Path of the file to read (relative to the project root). */
  path?: string;
  /** A short inline value. */
  text?: string;
  /** Extra line (iteration, source). */
  note?: string;
}

export interface AssignmentInput {
  port: PortDef;
  items: AssignmentItem[];
}

export interface AssignmentOptions {
  nodeTitle: string;
  iteration?: number | undefined;
  maxIterations?: number | undefined;
  inputs: AssignmentInput[];
  outputs: PortDef[];
  /** Submit a verdict (REVIEW-like outputs). */
  verdict: boolean;
  /** The node changes the working tree (its CHANGESET outputs are snapshots). */
  writes: boolean;
  extraInstructions: string;
  scratchPath: string;
  outPath: string;
  /** Widget-provided lines ("Verify: npm run check", "Run checks: …"). */
  extras: string[];
  /** Files dirty before the run that this run changed again. */
  overlapping: string[];
  /** Commit node: the files it may commit. */
  allowedFiles?: string[] | undefined;
  /** Whether the node may ask the user. */
  mayAsk: boolean;
}

/** The node's assignment (`assignment.md`). */
export function assignmentText(o: AssignmentOptions): string {
  const round = o.iteration ? ` (iteration ${o.iteration}${o.maxIterations ? ` of ${o.maxIterations}` : ''})` : '';
  const lines: string[] = [`# Assignment — ${o.nodeTitle}${round}`, '', '## Inputs'];
  if (o.inputs.length === 0) lines.push('- (none)');
  for (const input of o.inputs) {
    const head = `- \`${input.port.name}\` (${input.port.type}) — ${input.port.description || input.port.label}`;
    if (input.items.length === 1 && !input.items[0]!.note) {
      const it = input.items[0]!;
      lines.push(it.path ? `${head}: \`${it.path}\`` : `${head}: ${oneLineValue(it.text ?? '')}`);
      continue;
    }
    lines.push(`${head}:`);
    for (const it of input.items) {
      const value = it.path ? `\`${it.path}\`` : oneLineValue(it.text ?? '');
      lines.push(`  - ${it.note ? `${it.note}: ` : ''}${value}`);
    }
  }
  if (o.overlapping.length) {
    lines.push(
      '',
      '## Overlapping files',
      "These files had uncommitted changes before the run and were changed again; they mix the user's and the run's edits:",
      ...o.overlapping.map((f) => `- \`${f}\``),
    );
  }
  if (o.extras.length) lines.push('', '## Settings', ...o.extras.map((e) => `- ${e}`));
  if (o.allowedFiles) {
    lines.push(
      '',
      '## Files you may commit',
      ...(o.allowedFiles.length ? o.allowedFiles.map((f) => `- \`${f}\``) : ['- (none)']),
    );
  }
  if (o.extraInstructions.trim()) lines.push('', '## Extra instructions', o.extraInstructions.trim());
  lines.push('', '## Outputs to submit');
  const submitted = o.outputs.filter((p) => !(p.type === 'CHANGESET' || p.type === 'COMMIT'));
  for (const p of submitted) {
    const sections = p.sections?.length ? ` — sections: ${p.sections.map((s) => `\`${s}\``).join(', ')}` : '';
    lines.push(`- \`${p.name}\` (${p.type}, required)${sections}. ${p.description}`);
  }
  if (o.verdict)
    lines.push('- Also submit `verdict` ("approve" | "changes") and `findings` (at least one when "changes").');
  if (o.writes)
    lines.push(
      '- Your changes in the working tree are your other output: Oxytocin snapshots them when you submit. Do not commit or stage.',
    );
  if (submitted.length === 0 && !o.verdict) lines.push('- Only `summary`.');
  lines.push(
    '',
    '## How to submit',
    `Call \`oxy_workflow_submit\` with \`summary\` and \`outputs\` (for each output: \`{ "content": "<markdown>" }\`). If the tool is not available, write each output to \`${o.outPath}<port>.md\` and stop.`,
    '',
    '## Your folders',
    `- scratch (temporary files only): \`${o.scratchPath}\``,
  );
  if (!o.mayAsk) lines.push('', 'Do not ask the user questions: decide reasonably and note assumptions.');
  return lines.join('\n') + '\n';
}

const oneLineValue = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 300 ? `${t.slice(0, 300)}…` : t || '(empty)';
};

/** The short message typed into the agent's terminal. */
export function assignmentMessage(o: {
  nodeTitle: string;
  iteration?: number | undefined;
  assignmentPath: string;
}): string {
  const round = o.iteration ? ` (iteration ${o.iteration})` : '';
  return `[Workflow] Node "${o.nodeTitle}"${round} — read your assignment in ${o.assignmentPath}, follow your skill and finish with oxy_workflow_submit.`;
}

export const reminderMessage = (o: { nodeTitle: string }): string =>
  `[Workflow] "${o.nodeTitle}" is not finished yet: Oxytocin waits for oxy_workflow_submit with every required output. If you are done, submit now; if the tool is unavailable, write the outputs into your out/ folder.`;

export const revisionMessage = (comment: string): string =>
  `[Workflow] The user requested changes to your output: ${comment.trim() || '(no comment)'} — revise it and submit again with oxy_workflow_submit.`;
