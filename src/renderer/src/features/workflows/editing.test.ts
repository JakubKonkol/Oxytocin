import { describe, expect, it } from 'vitest';
import { builtinWorkflow } from '@shared/workflows/builtin-workflows';
import { builtinCatalog } from '@shared/workflows/catalog';
import type { Workflow } from '@shared/workflows/schema';
import { validate } from '@shared/workflows/validate';
import { addNode, connect, duplicateNodes, moveGroup, removeNodes, searchNodes, toggleMode } from './editing';

const catalog = builtinCatalog();
const reviewFix = () => structuredClone(builtinWorkflow('review-fix')!);

function blank(): Workflow {
  const wf = structuredClone(builtinWorkflow('spec-only')!);
  return { ...wf, id: 'blank', nodes: [], links: [], groups: [], notes: [] };
}

describe('workflow editing', () => {
  it('adds nodes with fresh ids, default widgets and the inherited agent', () => {
    const a = addNode(blank(), catalog, 'oxy.review', [10.4, 20.6]);
    const b = addNode(a.wf, catalog, 'oxy.review', [0, 0]);
    expect(a.nodeId).toBe('review');
    expect(b.nodeId).not.toBe('review');
    const node = b.wf.nodes[0]!;
    expect(node).toMatchObject({ type: 'oxy.review', pos: [10, 21], mode: 'active', agent: 'inherit' });
    expect(Object.keys(node.widgets).length).toBeGreaterThan(0);
    expect(addNode(blank(), catalog, 'oxy.nope', [0, 0]).nodeId).toBe('');
  });

  it('connects compatible ports, replaces a single input and refuses incompatible types and duplicates', () => {
    let wf = blank();
    ({ wf } = addNode(wf, catalog, 'oxy.input', [0, 0]));
    ({ wf } = addNode(wf, catalog, 'oxy.specs', [300, 0]));
    ({ wf } = addNode(wf, catalog, 'oxy.git-changes', [0, 300]));
    const ok = connect(wf, catalog, ['input', 'brief'], ['specs', 'brief']);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(connect(ok.wf, catalog, ['input', 'brief'], ['specs', 'brief'])).toEqual({
      ok: false,
      reason: 'Already connected.',
    });
    // CHANGESET cannot feed a TEXT input.
    const r1 = connect(ok.wf, catalog, ['git-changes', 'changes'], ['specs', 'brief']);
    expect(r1.ok).toBe(false);
    // A second Input replaces the single input's link.
    const two = addNode(ok.wf, catalog, 'oxy.input', [0, 150]);
    const replaced = connect(two.wf, catalog, [two.nodeId, 'brief'], ['specs', 'brief']);
    expect(replaced.ok && replaced.wf.links.filter((l) => l.to[0] === 'specs' && l.to[1] === 'brief')).toEqual([
      expect.objectContaining({ from: [two.nodeId, 'brief'] }),
    ]);
  });

  it('makes a link back inside a loop group a carried link and refuses other cycles', () => {
    const wf = reviewFix();
    const withoutCarried = { ...wf, links: wf.links.filter((l) => !l.carried) };
    const loop = connect(withoutCarried, catalog, ['fix', 'changes'], ['review', 'changes']);
    expect(loop.ok && loop.wf.links.at(-1)).toMatchObject({ carried: true, from: ['fix', 'changes'] });
    // The plain link into review.changes stays: carried and plain links feed different iterations.
    expect(loop.ok && loop.wf.links.some((l) => l.id === 'l1')).toBe(true);
    const outside = { ...withoutCarried, groups: [] };
    const refused = connect(outside, catalog, ['fix', 'changes'], ['review', 'changes']);
    expect(refused).toEqual({ ok: false, reason: expect.stringContaining('cycle') as string });
  });

  it('toggles bypass and mute on a selection (all → active again)', () => {
    const wf = reviewFix();
    const once = toggleMode(wf, ['review', 'fix'], 'bypassed');
    expect(once.nodes.filter((n) => n.mode === 'bypassed').map((n) => n.id)).toEqual(['review', 'fix', 'commit']);
    const back = toggleMode(once, ['review', 'fix'], 'bypassed');
    expect(back.nodes.find((n) => n.id === 'review')!.mode).toBe('active');
    // A mixed selection gets the mode first.
    const mixed = toggleMode(wf, ['fix', 'commit'], 'bypassed');
    expect(mixed.nodes.find((n) => n.id === 'fix')!.mode).toBe('bypassed');
    expect(toggleMode(wf, ['missing'], 'muted')).toBe(wf);
  });

  it('removes nodes with their links, group membership and loop exit condition', () => {
    const wf = removeNodes(reviewFix(), ['review']);
    expect(wf.links.some((l) => l.from[0] === 'review' || l.to[0] === 'review')).toBe(false);
    expect(wf.groups[0]!.nodes).toEqual(['fix']);
    expect(wf.groups[0]!.loop?.until).toBeUndefined();
  });

  it('duplicates nodes with the links between them and moves a group with its members', () => {
    const wf = reviewFix();
    const dup = duplicateNodes(wf, ['review', 'fix']);
    expect(dup.ids).toHaveLength(2);
    const inner = dup.wf.links.filter((l) => dup.ids.includes(l.from[0]) && dup.ids.includes(l.to[0]));
    expect(inner.length).toBe(
      wf.links.filter((l) => ['review', 'fix'].includes(l.from[0]) && ['review', 'fix'].includes(l.to[0])).length,
    );
    expect(new Set(dup.wf.links.map((l) => l.id)).size).toBe(dup.wf.links.length);
    expect(validate(dup.wf, catalog).filter((p) => p.message.includes('id'))).toEqual([]);

    const g = wf.groups[0]!;
    const moved = moveGroup(wf, g.id, [g.bounds[0] + 100, g.bounds[1] - 20]);
    const review = (w: Workflow) => w.nodes.find((n) => n.id === 'review')!.pos;
    expect(review(moved)).toEqual([review(wf)[0] + 100, review(wf)[1] - 20]);
    expect(moved.groups[0]!.bounds.slice(0, 2)).toEqual([g.bounds[0] + 100, g.bounds[1] - 20]);
  });
});

describe('node search', () => {
  it('ranks title matches before description and port type matches', () => {
    expect(searchNodes(catalog, 'show')[0]?.id).toBe('oxy.show');
    expect(searchNodes(catalog, 'REVIEW').map((d) => d.id)).toContain('oxy.fix');
    expect(searchNodes(catalog, 'zzz')).toEqual([]);
  });
});
