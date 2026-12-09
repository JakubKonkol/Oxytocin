import type { NodeTypeDef, PortDef, WidgetDef } from './schema';

/**
 * The built-in node catalog (node-catalog.md). Ids are stable (`oxy.<name>`); bump `version` when ports change.
 * Nodes of later stages (Command, Route) are not registered until their executors exist.
 */

const inP = (
  name: string,
  label: string,
  type: PortDef['type'],
  description: string,
  extra: Partial<PortDef> = {},
): PortDef => ({ name, label, type, description, ...extra });
const outP = inP;

const select = (name: string, label: string, options: [string, string][], def: string): WidgetDef => ({
  name,
  label,
  kind: 'select',
  options: options.map(([value, l]) => ({ value, label: l })),
  default: def,
});
const toggle = (name: string, label: string, def: boolean): WidgetDef => ({
  name,
  label,
  kind: 'toggle',
  default: def,
});
const text = (name: string, label: string, def = '', multiline = false): WidgetDef => ({
  name,
  label,
  kind: 'text',
  default: def,
  ...(multiline ? { multiline: true } : {}),
});

/** Every agent node also has this widget (extra text appended to its assignment). */
export const INSTRUCTIONS_WIDGET: WidgetDef = text('instructions', 'Instructions', '', true);

const agentNode = (def: NodeTypeDef): NodeTypeDef => ({
  ...def,
  widgets: [...def.widgets, INSTRUCTIONS_WIDGET],
});

export const BUILTIN_NODE_TYPES: NodeTypeDef[] = [
  // ── Input ──
  {
    id: 'oxy.input',
    version: 1,
    title: 'Input',
    category: 'Input',
    description: 'Collects the text a workflow starts from: a prompt typed here or in the run dialog.',
    color: 'blue',
    inputs: [
      inP('text', 'Text', 'TEXT', 'The prompt', { widget: 'text', required: false }),
      inP('context', 'Context', 'TEXT', 'Extra text blocks appended under "## Context"', {
        required: false,
        list: true,
      }),
      inP('files', 'Files', 'FILES', 'Files the agents should read first', { required: false }),
    ],
    outputs: [outP('brief', 'Brief', 'TEXT', 'The composed brief: text, context blocks and the list of files')],
    widgets: [
      text('text', 'Text', '', true),
      toggle('askAtRun', 'Ask at run', true),
      text('label', 'Run dialog label', 'What should be done?'),
    ],
    executor: { kind: 'builtin', id: 'input' },
  },
  {
    id: 'oxy.scratchpad',
    version: 1,
    title: 'Scratchpad',
    category: 'Input',
    description: "The text of the project's Scratchpad at the moment the run starts (or one of its sections).",
    color: 'blue',
    inputs: [
      inP('section', 'Section', 'TEXT', 'A heading of the scratchpad; empty = the whole scratchpad', {
        widget: 'section',
        required: false,
      }),
    ],
    outputs: [outP('text', 'Text', 'TEXT', 'The scratchpad snapshot')],
    widgets: [text('section', 'Section')],
    executor: { kind: 'builtin', id: 'scratchpad' },
  },
  {
    id: 'oxy.file',
    version: 1,
    title: 'File',
    category: 'Input',
    description: 'Reads one or more project files (paths relative to the project, one per line).',
    color: 'blue',
    inputs: [inP('path', 'Path', 'FILES', 'Project-relative paths, one per line', { widget: 'path', required: false })],
    outputs: [
      outP('document', 'Document', 'DOCUMENT', "The files' contents (several: concatenated with headings)"),
      outP('files', 'Files', 'FILES', 'The resolved paths'),
    ],
    widgets: [text('path', 'Paths', '', true)],
    executor: { kind: 'builtin', id: 'file' },
  },
  // ── Git ──
  {
    id: 'oxy.git-changes',
    version: 1,
    title: 'Git changes',
    category: 'Git',
    description: 'The uncommitted changes that already exist, as a CHANGESET (the start of Review & fix).',
    color: 'violet',
    inputs: [inP('ref', 'Ref', 'TEXT', 'Compare against this ref instead of HEAD', { widget: 'ref', required: false })],
    outputs: [outP('changes', 'Changes', 'CHANGESET', 'HEAD (or the ref) → the working tree now')],
    widgets: [
      select(
        'scope',
        'Scope',
        [
          ['uncommitted', 'Uncommitted changes'],
          ['branch', 'Branch vs ref'],
        ],
        'uncommitted',
      ),
      text('ref', 'Ref', 'main'),
    ],
    executor: { kind: 'builtin', id: 'git-changes' },
  },
  // ── Agents ──
  agentNode({
    id: 'oxy.specs',
    version: 1,
    title: 'Specs',
    category: 'Agents',
    description: 'Turns a brief into a requirements specification (R1…) for the planned change.',
    color: 'amber',
    inputs: [
      inP('brief', 'Brief', 'TEXT', 'What the user wants'),
      inP('context', 'Context', 'DOCUMENT', 'Research, existing docs, earlier decisions', {
        required: false,
        list: true,
      }),
      inP('files', 'Files', 'FILES', 'Files to read first', { required: false }),
    ],
    outputs: [
      outP('spec', 'Spec', 'SPEC', 'The specification', {
        keep: true,
        sections: ['## Goal', '## Requirements', '## Acceptance criteria'],
      }),
    ],
    widgets: [
      select(
        'detail',
        'Detail',
        [
          ['concise', 'Concise'],
          ['standard', 'Standard'],
          ['thorough', 'Thorough'],
        ],
        'standard',
      ),
      toggle('askQuestions', 'May ask questions', true),
    ],
    executor: { kind: 'agent', skill: 'specs', access: 'read-only' },
  }),
  agentNode({
    id: 'oxy.plan',
    version: 1,
    title: 'Plan',
    category: 'Agents',
    description: 'An ordered, file-level implementation plan for a specification.',
    color: 'amber',
    inputs: [inP('spec', 'Spec', 'SPEC', 'The specification')],
    outputs: [outP('plan', 'Plan', 'PLAN', 'The plan', { sections: ['## Steps'] })],
    widgets: [],
    executor: { kind: 'agent', skill: 'plan', access: 'read-only' },
    bypass: { plan: 'spec' },
  }),
  agentNode({
    id: 'oxy.implement',
    version: 1,
    title: 'Implement',
    category: 'Agents',
    description: 'Implements the specification in the working tree; its output is the uncommitted changes.',
    color: 'green',
    inputs: [
      inP('spec', 'Spec', 'DOCUMENT', 'The approved specification or a plan'),
      inP('plan', 'Plan', 'PLAN', 'Drives the order of work when linked', { required: false }),
      inP('context', 'Context', 'DOCUMENT', 'Supporting documents', { required: false, list: true }),
    ],
    outputs: [
      outP('changes', 'Changes', 'CHANGESET', 'The uncommitted changes (snapshot after the agent submits)'),
      outP('notes', 'Notes', 'DOCUMENT', 'What was done, deviations, checks'),
    ],
    widgets: [text('verify', 'Verify (commands)')],
    executor: { kind: 'agent', skill: 'implement', access: 'edit', session: 'continue-allowed' },
  }),
  agentNode({
    id: 'oxy.review',
    version: 1,
    title: 'Review',
    category: 'Agents',
    description: 'Confronts the uncommitted changes with the specification; approval must be earned with evidence.',
    color: 'red',
    inputs: [
      inP('changes', 'Changes', 'CHANGESET', 'The uncommitted changes'),
      inP('spec', 'Spec', 'DOCUMENT', 'What the changes must satisfy'),
      inP('previous', 'Previous', 'REVIEW', "The previous round's review", { required: false }),
    ],
    outputs: [
      outP('review', 'Review', 'REVIEW', 'Verdict, requirement coverage and findings', {
        keep: true,
        sections: ['## Verdict', '## Findings'],
      }),
      outP('changes', 'Changes', 'CHANGESET', 'The judged changes, passed through'),
    ],
    widgets: [
      select(
        'strictness',
        'Strictness',
        [
          ['strict', 'Strict'],
          ['standard', 'Standard'],
        ],
        'strict',
      ),
      text('focus', 'Focus'),
      text('runChecks', 'Run checks (commands)'),
    ],
    executor: { kind: 'agent', skill: 'review', access: 'read-only', verdict: true },
  }),
  agentNode({
    id: 'oxy.fix',
    version: 1,
    title: 'Fix',
    category: 'Agents',
    description: 'Fixes the uncommitted changes according to a review.',
    color: 'green',
    inputs: [
      inP('review', 'Review', 'REVIEW', 'The findings to address'),
      inP('changes', 'Changes', 'CHANGESET', 'The current changes'),
      inP('spec', 'Spec', 'DOCUMENT', 'The reference when a finding is unclear', { required: false }),
    ],
    outputs: [
      outP('changes', 'Changes', 'CHANGESET', 'The changes after the fix'),
      outP('notes', 'Notes', 'DOCUMENT', 'Each finding: fixed / not fixed with reason'),
    ],
    widgets: [
      select(
        'session',
        'Session',
        [
          ['new', 'New session'],
          ['continue', 'Continue an upstream session'],
        ],
        'new',
      ),
      select(
        'minSeverity',
        'Fix findings',
        [
          ['all', 'All findings'],
          ['minor', 'Minor and above'],
          ['major', 'Major and above'],
        ],
        'minor',
      ),
    ],
    executor: { kind: 'agent', skill: 'fix', access: 'edit', session: 'continue-allowed' },
    bypass: { changes: 'changes' },
  }),
  agentNode({
    id: 'oxy.test-writer',
    version: 1,
    title: 'Write tests',
    category: 'Agents',
    description: 'Adds or updates automated tests for the specified behavior (or reproduces a bug).',
    color: 'teal',
    inputs: [
      inP('spec', 'Spec', 'DOCUMENT', 'The behavior to test'),
      inP('changes', 'Changes', 'CHANGESET', 'Tests for these changes', { required: false }),
    ],
    outputs: [
      outP('changes', 'Changes', 'CHANGESET', 'The changes including the tests'),
      outP('notes', 'Notes', 'DOCUMENT', 'Tests added, how to run them, the current result'),
    ],
    widgets: [
      select(
        'mode',
        'Mode',
        [
          ['cover', 'Cover the changes'],
          ['reproduce', 'Reproduce (test must fail)'],
        ],
        'cover',
      ),
      text('command', 'Test command'),
    ],
    executor: { kind: 'agent', skill: 'test-writer', access: 'edit', session: 'continue-allowed' },
    bypass: { changes: 'changes' },
  }),
  agentNode({
    id: 'oxy.research',
    version: 1,
    title: 'Research',
    category: 'Agents',
    description: 'One independent line of research; several Research nodes on one question run in parallel.',
    color: 'sky',
    inputs: [
      inP('question', 'Question', 'TEXT', 'What to find out'),
      inP('context', 'Context', 'DOCUMENT', 'Supporting documents', { required: false, list: true }),
    ],
    outputs: [
      outP('report', 'Report', 'RESEARCH', 'Answer, findings with evidence, sources', {
        sections: ['## Answer', '## Findings'],
      }),
    ],
    widgets: [
      select(
        'angle',
        'Angle',
        [
          ['codebase', 'Codebase'],
          ['external', 'External docs & web'],
          ['alternatives', 'Alternatives & prior art'],
          ['risks', 'Risks'],
          ['custom', 'Custom'],
        ],
        'codebase',
      ),
      text('focus', 'Focus'),
      select(
        'depth',
        'Depth',
        [
          ['quick', 'Quick'],
          ['standard', 'Standard'],
          ['deep', 'Deep'],
        ],
        'standard',
      ),
    ],
    executor: { kind: 'agent', skill: 'research', access: 'read-only' },
  }),
  agentNode({
    id: 'oxy.synthesize',
    version: 1,
    title: 'Synthesize',
    category: 'Agents',
    description: 'Merges several documents (usually research reports) into one Markdown document.',
    color: 'sky',
    inputs: [
      inP('reports', 'Reports', 'DOCUMENT', 'Two or more documents', { list: true }),
      inP('question', 'Question', 'TEXT', 'What the document must answer', { required: false }),
    ],
    outputs: [outP('document', 'Document', 'RESEARCH', 'The merged document', { keep: true })],
    widgets: [
      select(
        'format',
        'Format',
        [
          ['report', 'Report'],
          ['decision', 'Decision record'],
          ['comparison', 'Comparison table'],
          ['brief', 'Brief (one page)'],
        ],
        'report',
      ),
      toggle('resolveConflicts', 'Resolve conflicts', true),
    ],
    executor: { kind: 'agent', skill: 'synthesize', access: 'read-only' },
  }),
  agentNode({
    id: 'oxy.summary',
    version: 1,
    title: 'Summary',
    category: 'Agents',
    description: 'Summarizes what the run changed; shown when the run ends.',
    color: 'green',
    inputs: [
      inP('changes', 'Changes', 'CHANGESET', "The run's changes"),
      inP('spec', 'Spec', 'DOCUMENT', 'The specification', { required: false }),
      inP('reviews', 'Reviews', 'REVIEW', 'Every review, in order', { required: false, list: true }),
      inP('notes', 'Notes', 'DOCUMENT', 'Implement/Fix notes', { required: false, list: true }),
      inP('commit', 'Commit', 'COMMIT', 'The commit, if one was made', { required: false }),
    ],
    outputs: [outP('summary', 'Summary', 'SUMMARY', 'What changed', { keep: true, sections: ['## What changed'] })],
    widgets: [
      select(
        'audience',
        'Audience',
        [
          ['me', 'Me'],
          ['pr', 'Pull request description'],
          ['changelog', 'Changelog entry'],
        ],
        'me',
      ),
    ],
    executor: { kind: 'agent', skill: 'summary', access: 'read-only' },
  }),
  agentNode({
    id: 'oxy.commit',
    version: 1,
    title: 'Commit',
    category: 'Git',
    description: "Commits the run's changes with a message that fits the repository. Never pushes.",
    color: 'teal',
    inputs: [
      inP('changes', 'Changes', 'CHANGESET', "The run's changes"),
      inP('context', 'Context', 'DOCUMENT', 'Spec or summary to write the message from', { required: false }),
    ],
    outputs: [
      outP('changes', 'Changes', 'CHANGESET', 'The changes, passed through'),
      outP('commit', 'Commit', 'COMMIT', 'Sha, message and files'),
    ],
    widgets: [
      select(
        'style',
        'Message style',
        [
          ['repository', 'Follow the repository'],
          ['conventional', 'Conventional Commits'],
        ],
        'repository',
      ),
      toggle('includeBaselineFiles', 'Include files dirty before the run', false),
    ],
    executor: { kind: 'agent', skill: 'commit', access: 'commit' },
    bypass: { changes: 'changes' },
    optional: true,
  }),
  agentNode({
    id: 'oxy.agent',
    version: 1,
    title: 'Agent',
    category: 'Agents',
    description: 'A blank agent node with its own skill text, for anything the catalog lacks.',
    color: 'violet',
    inputs: [
      inP('input', 'Input', 'TEXT', 'What to work on', { widget: 'input', required: false }),
      inP('context', 'Context', 'DOCUMENT', 'Supporting documents', { required: false, list: true }),
      inP('changes', 'Changes', 'CHANGESET', 'Changes to look at (or to continue)', { required: false }),
    ],
    outputs: [
      outP('result', 'Result', 'DOCUMENT', 'The result document'),
      outP('changes', 'Changes', 'CHANGESET', 'With edit access: the changes after this node; else passed through'),
    ],
    widgets: [
      text('input', 'Input', '', true),
      text('skill', 'Skill', '', true),
      select(
        'access',
        'Access',
        [
          ['read-only', 'Read-only'],
          ['edit', 'Edit the project'],
        ],
        'read-only',
      ),
      text('sections', 'Required headings (comma-separated)'),
      toggle('verdict', 'Result carries a verdict', false),
    ],
    executor: { kind: 'agent', skill: '', access: 'read-only', session: 'continue-allowed' },
    bypass: { changes: 'changes', result: 'context' },
  }),
  // ── Control ──
  {
    id: 'oxy.approval',
    version: 1,
    title: 'Approval',
    category: 'Control',
    description: 'Shows a document and asks you to approve it, request changes or reject.',
    color: 'amber',
    inputs: [inP('document', 'Document', 'DOCUMENT', 'The document to approve')],
    outputs: [
      outP('approved', 'Approved', 'DOCUMENT', 'The approved (possibly edited) document'),
      outP('feedback', 'Feedback', 'TEXT', 'Your comments'),
    ],
    widgets: [
      text('title', 'Dialog title', 'Approve the document'),
      toggle('allowEdit', 'Allow editing', true),
      select(
        'onReject',
        'On reject',
        [
          ['stop', 'Stop the run'],
          ['fail', 'Fail the node'],
        ],
        'stop',
      ),
    ],
    executor: { kind: 'builtin', id: 'approval' },
    bypass: { approved: 'document' },
    optional: true,
  },
  {
    id: 'oxy.join',
    version: 1,
    title: 'Join',
    category: 'Control',
    description: 'Concatenates several texts or documents into one document.',
    color: 'pink',
    inputs: [inP('parts', 'Parts', '*', 'Texts or documents', { list: true })],
    outputs: [outP('document', 'Document', 'DOCUMENT', 'The parts, each under a heading')],
    widgets: [toggle('headings', 'Headings', true), text('title', 'Title')],
    executor: { kind: 'builtin', id: 'join' },
  },
  {
    id: 'oxy.reroute',
    version: 1,
    title: 'Reroute',
    category: 'Control',
    description: 'Only redirects a link (tidiness on the canvas).',
    color: 'pink',
    inputs: [inP('in', 'In', '*', 'Any value')],
    outputs: [outP('out', 'Out', '*', 'The same value')],
    widgets: [],
    executor: { kind: 'builtin', id: 'reroute' },
    bypass: { out: 'in' },
  },
  // ── Output ──
  {
    id: 'oxy.show',
    version: 1,
    title: 'Show',
    category: 'Output',
    description: "Shows a value in the run's results when the run ends.",
    color: 'green',
    inputs: [inP('value', 'Value', '*', 'A document, text, changeset or review')],
    outputs: [outP('value', 'Value', '*', 'Passes through')],
    widgets: [text('title', 'Title', 'Result'), toggle('openWhenDone', 'Open when done', true)],
    executor: { kind: 'builtin', id: 'show' },
    bypass: { value: 'value' },
  },
  {
    id: 'oxy.save-file',
    version: 1,
    title: 'Save to file',
    category: 'Output',
    description: 'Writes a document into the project — the only node that does.',
    color: 'green',
    inputs: [inP('document', 'Document', 'DOCUMENT', 'The document to save')],
    outputs: [
      outP('document', 'Document', 'DOCUMENT', 'Passes through'),
      outP('files', 'Files', 'FILES', 'The written path'),
    ],
    widgets: [
      text('path', 'Path', 'docs/{{workflow}}/{{date}}-{{slug}}.md'),
      select(
        'ifExists',
        'If the file exists',
        [
          ['number', 'Add a number'],
          ['overwrite', 'Overwrite'],
        ],
        'number',
      ),
    ],
    executor: { kind: 'builtin', id: 'save-file' },
    bypass: { document: 'document' },
    optional: true,
    writes: true,
  },
  {
    id: 'oxy.to-scratchpad',
    version: 1,
    title: 'Copy to scratchpad',
    category: 'Output',
    description: "Appends a text to the project's Scratchpad.",
    color: 'green',
    inputs: [inP('text', 'Text', 'TEXT', 'The text')],
    outputs: [outP('text', 'Text', 'TEXT', 'Passes through')],
    widgets: [
      select(
        'mode',
        'Mode',
        [
          ['append', 'Append under a heading'],
          ['replace', 'Replace'],
        ],
        'append',
      ),
    ],
    executor: { kind: 'builtin', id: 'to-scratchpad' },
    bypass: { text: 'text' },
    optional: true,
  },
  {
    id: 'oxy.notify',
    version: 1,
    title: 'Notify',
    category: 'Output',
    description: 'A desktop notification when the run reaches this node.',
    color: 'green',
    inputs: [inP('value', 'Value', '*', 'Any value')],
    outputs: [outP('value', 'Value', '*', 'Passes through')],
    widgets: [
      text('title', 'Title', 'Workflow update'),
      select(
        'level',
        'Level',
        [
          ['info', 'Info'],
          ['warning', 'Warning'],
        ],
        'info',
      ),
    ],
    executor: { kind: 'builtin', id: 'notify' },
    bypass: { value: 'value' },
    optional: true,
  },
];

export type Catalog = ReadonlyMap<string, NodeTypeDef>;

export const builtinCatalog = (): Catalog => new Map(BUILTIN_NODE_TYPES.map((t) => [t.id, t]));

/** The access an agent node runs with (the generic Agent node takes it from its widget). */
export function accessOf(def: NodeTypeDef, widgets: Record<string, unknown>): 'read-only' | 'edit' | 'commit' | null {
  if (def.executor.kind !== 'agent') return null;
  if (def.id === 'oxy.agent') return widgets['access'] === 'edit' ? 'edit' : 'read-only';
  return def.executor.access;
}

/** Whether a node changes the working tree (writers run one at a time). */
export function writesOf(def: NodeTypeDef, widgets: Record<string, unknown>): boolean {
  if (def.writes) return true;
  const access = accessOf(def, widgets);
  return access === 'edit' || access === 'commit';
}

/** A widget or meta value as text (objects never stringify as "[object Object]"). */
export function str(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return fallback;
}

/** Widget value with the type's default. */
export function widgetValue(def: NodeTypeDef, widgets: Record<string, unknown>, name: string): unknown {
  if (name in widgets && widgets[name] !== undefined) return widgets[name];
  return def.widgets.find((w) => w.name === name)?.default;
}

/** The label of a select widget's value ("strict" → "Strict"). */
export function widgetLabel(def: NodeTypeDef, widgets: Record<string, unknown>, name: string): string {
  const w = def.widgets.find((x) => x.name === name);
  const v = widgetValue(def, widgets, name);
  if (w?.kind === 'select') return w.options.find((o) => o.value === v)?.label ?? str(v);
  if (w?.kind === 'toggle') return v ? 'on' : 'off';
  return str(v);
}

/** Default widget values of a new node of this type. */
export function defaultWidgets(def: NodeTypeDef): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const w of def.widgets) if (w.default !== undefined) out[w.name] = w.default;
  return out;
}
