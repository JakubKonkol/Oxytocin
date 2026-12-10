import { describe, expect, it } from 'vitest';
import { BUILTIN_WORKFLOWS, builtinWorkflow } from './builtin-workflows';
import { BUILTIN_NODE_TYPES, builtinCatalog } from './catalog';
import { NodeTypeDefSchema, type Workflow } from './schema';
import { BUILTIN_SKILLS } from './skills';
import { canConnect } from './types';
import { validate } from './validate';

const catalog = builtinCatalog();
const clone = (id: string): Workflow => structuredClone(builtinWorkflow(id)!);

describe('port types', () => {
  it('connects same types, subtypes and coercions; refuses the rest', () => {
    expect(canConnect('SPEC', 'DOCUMENT')).toEqual({ ok: true });
    expect(canConnect('SPEC', 'TEXT')).toEqual({ ok: true, coercion: 'document-to-text' });
    expect(canConnect('TEXT', 'DOCUMENT')).toEqual({ ok: true, coercion: 'text-to-document' });
    expect(canConnect('REVIEW', 'VERDICT')).toEqual({ ok: true, coercion: 'to-verdict' });
    expect(canConnect('CHANGESET', 'FILES')).toEqual({ ok: true, coercion: 'changeset-to-files' });
    expect(canConnect('*', 'COMMIT').ok).toBe(true);
    expect(canConnect('DOCUMENT', 'SPEC').ok).toBe(false);
    expect(canConnect('TEXT', 'CHANGESET').ok).toBe(false);
  });
});

describe('catalog', () => {
  it('every built-in node type is valid and has at least one input and one output', () => {
    for (const t of BUILTIN_NODE_TYPES) {
      expect(NodeTypeDefSchema.safeParse(t).success, t.id).toBe(true);
      expect(t.inputs.length).toBeGreaterThan(0);
      expect(t.outputs.length).toBeGreaterThan(0);
      for (const [out, inp] of Object.entries(t.bypass ?? {})) {
        expect(
          t.outputs.some((p) => p.name === out),
          `${t.id} bypass ${out}`,
        ).toBe(true);
        expect(
          t.inputs.some((p) => p.name === inp),
          `${t.id} bypass ${inp}`,
        ).toBe(true);
      }
      if (t.executor.kind === 'agent' && t.id !== 'oxy.agent')
        expect(t.executor.skill in BUILTIN_SKILLS, t.id).toBe(true);
    }
  });
});

describe('validation', () => {
  it('built-in workflows validate with no errors or warnings', () => {
    for (const wf of BUILTIN_WORKFLOWS) expect(validate(wf, catalog), wf.id).toEqual([]);
  });

  it('reports a type mismatch', () => {
    const wf = clone('feature');
    wf.links.push({ id: 'bad', from: ['input', 'brief'], to: ['review', 'changes'] });
    expect(validate(wf, catalog).map((p) => p.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('TEXT cannot be connected to CHANGESET')]),
    );
  });

  it('reports a missing required input', () => {
    const wf = clone('feature');
    wf.links = wf.links.filter((l) => l.id !== 'l1');
    expect(validate(wf, catalog).some((p) => p.nodeId === 'specs' && p.message.includes('not connected'))).toBe(true);
  });

  it('reports a cycle outside a loop group', () => {
    const wf = clone('research');
    wf.links.push({ id: 'c', from: ['synthesize', 'document'], to: ['research-code', 'context'] });
    expect(validate(wf, catalog).some((p) => p.message.includes('cycle'))).toBe(true);
  });

  it('reports a carried link outside a loop group', () => {
    const wf = clone('research');
    wf.links.push({ id: 'c', from: ['synthesize', 'document'], to: ['research-code', 'context'], carried: true });
    expect(validate(wf, catalog).some((p) => p.message.includes('carried link must connect'))).toBe(true);
  });

  it('reports two writers that are not ordered', () => {
    const wf = clone('bugfix');
    wf.links = wf.links.filter((l) => l.id !== 'l3');
    expect(validate(wf, catalog).some((p) => p.message.includes('both change the working tree'))).toBe(true);
  });

  it('refuses a bypass whose unmapped output feeds a required input', () => {
    const wf = clone('feature');
    wf.nodes.find((n) => n.id === 'specs')!.mode = 'bypassed';
    expect(validate(wf, catalog).some((p) => p.nodeId === 'specs' && p.message.includes('cannot be bypassed'))).toBe(
      true,
    );
  });

  it('reports a session continuation of a node that is not upstream', () => {
    const wf = clone('bugfix');
    wf.nodes.find((n) => n.id === 'fix')!.session = { continueFrom: 'summary' };
    expect(validate(wf, catalog).some((p) => p.message.includes('continue the session'))).toBe(true);
  });

  it('a session continuation needs the same account; a removed account or profile is an error', () => {
    const wf = clone('bugfix');
    wf.defaults.agent = { ...wf.defaults.agent, launchId: 'ai:account:work' };
    wf.nodes.find((n) => n.id === 'implement')!.agent = { launch: 'claude-code' };
    expect(validate(wf, catalog).some((p) => p.message.includes('same account'))).toBe(true);
    wf.nodes.find((n) => n.id === 'implement')!.agent = 'inherit';
    expect(validate(wf, catalog).some((p) => p.message.includes('same account'))).toBe(false);
    const gone = validate(wf, catalog, { aiLaunches: { 'ai:account:work': false } });
    expect(gone.some((p) => p.severity === 'error' && p.message.includes('no longer exists'))).toBe(true);
    expect(validate(wf, catalog, { aiLaunches: { 'ai:account:work': true } }).some((p) => p.severity === 'error')).toBe(
      false,
    );
  });

  it('reports an unknown node type and a loop stopping on a node outside it', () => {
    const wf = clone('feature');
    wf.nodes.push({ id: 'x', type: 'custom.gone', typeVersion: 1, pos: [0, 0], mode: 'active', widgets: {} });
    wf.groups[0]!.loop!.until = { node: 'summary', port: 'summary', equals: 'approve' };
    const messages = validate(wf, catalog).map((p) => p.message);
    expect(messages.some((m) => m.includes('Unknown node type'))).toBe(true);
    expect(messages.some((m) => m.includes('stops on a node that is not in it'))).toBe(true);
  });

  it('warns about missing CLIs and the MCP server; needs git for writers', () => {
    const wf = clone('feature');
    const problems = validate(wf, catalog, {
      clis: { 'claude-code': false },
      mcp: { enabled: false, running: false },
      isRepo: false,
    });
    expect(problems.some((p) => p.severity === 'warning' && p.message.includes('not installed'))).toBe(true);
    expect(problems.some((p) => p.severity === 'warning' && p.message.includes('MCP'))).toBe(true);
    expect(problems.some((p) => p.severity === 'error' && p.message.includes('needs a Git repository'))).toBe(true);
  });
});
