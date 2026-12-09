import { describe, expect, it } from 'vitest';
import { builtinCatalog } from '@shared/workflows/catalog';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import { checkSubmission, needsVerdict, outputPortsOf } from './submission';

const catalog = builtinCatalog();
const feature = builtinWorkflow('feature')!;

describe('checkSubmission', () => {
  const specPorts = outputPortsOf(feature, catalog, 'specs');
  const check = (raw: unknown, o: Partial<Parameters<typeof checkSubmission>[1]> = {}) =>
    checkSubmission(raw, { ports: specPorts, verdict: false, now: 1, from: 'specs', ...o });

  it('accepts a spec with its sections and requirement ids', () => {
    const r = check({
      summary: 'ok',
      outputs: { spec: { content: '## Goal\nx\n## Requirements\n- R1 a\n## Acceptance criteria\n- y' } },
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.outputs['spec']).toMatchObject({ type: 'SPEC', from: 'specs' });
  });

  it('lists every problem: missing sections, requirement ids, unknown outputs, empty summary', () => {
    const r = check({ summary: 'x', outputs: { spec: { content: '# Spec' }, extra: { content: 'y' } } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join('\n')).toContain('## Goal');
      expect(r.errors.join('\n')).toContain('requirement ids');
      expect(r.errors.join('\n')).toContain('Unknown output "extra"');
    }
    expect(check({ summary: '', outputs: {} }).ok).toBe(false);
  });

  it('reads an output from a file the caller resolved, and refuses an unreadable path', () => {
    const content = '## Goal\n## Requirements\nR1\n## Acceptance criteria\n';
    expect(check({ summary: 's', outputs: { spec: { path: 'out/spec.md' } } }, { files: { spec: content } }).ok).toBe(
      true,
    );
    const r = check({ summary: 's', outputs: { spec: { path: '../../etc/passwd' } } });
    expect(r.ok).toBe(false);
  });

  it('requires a verdict for reviews and findings for "changes"', () => {
    const ports = outputPortsOf(feature, catalog, 'review');
    expect(needsVerdict(feature, catalog, 'review')).toBe(true);
    expect(needsVerdict(feature, catalog, 'specs')).toBe(false);
    const doc = { review: { content: '## Verdict\nchanges\n## Findings\n- a' } };
    const base = { ports, verdict: true, now: 1, from: 'review#1' };
    expect(checkSubmission({ summary: 's', outputs: doc }, base).ok).toBe(false);
    expect(checkSubmission({ summary: 's', outputs: doc, verdict: 'changes', findings: [] }, base).ok).toBe(false);
    const nit = checkSubmission(
      { summary: 's', outputs: doc, verdict: 'changes', findings: [{ severity: 'nit', message: 'x' }] },
      base,
    );
    expect(nit.ok).toBe(false);
    const ok = checkSubmission(
      { summary: 's', outputs: doc, verdict: 'changes', findings: [{ severity: 'major', message: 'x' }] },
      base,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.outputs['review']?.meta).toMatchObject({ verdict: 'changes' });
  });

  it("applies the generic Agent node's headings and verdict toggle", () => {
    const wf = structuredClone(feature);
    wf.nodes.push({
      id: 'custom',
      type: 'oxy.agent',
      typeVersion: 1,
      pos: [0, 0],
      mode: 'active',
      widgets: { skill: 'Do it', sections: 'Result, ## Risks', verdict: true },
    });
    const ports = outputPortsOf(wf, catalog, 'custom');
    expect(ports.find((p) => p.name === 'result')).toMatchObject({
      type: 'REVIEW',
      sections: ['## Result', '## Risks'],
    });
    expect(needsVerdict(wf, catalog, 'custom')).toBe(true);
  });
});
