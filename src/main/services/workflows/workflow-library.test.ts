import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '@shared/logging/logger';
import { WorkflowLibrary } from './workflow-library';

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('WorkflowLibrary', () => {
  let lib: WorkflowLibrary | undefined;
  afterEach(() => lib?.dispose());

  it('creates, saves, duplicates and removes user workflows; built-ins stay read-only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oxy-wf-lib-'));
    lib = new WorkflowLibrary(dir, logger, () => 1000);
    await lib.ready;
    expect(
      lib
        .list()
        .entries.filter((e) => e.builtin)
        .map((e) => e.workflow.id),
    ).toContain('feature');

    const wf = await lib.create('Release notes');
    expect(wf).toMatchObject({ id: 'release-notes', name: 'Release notes', nodes: [], defaults: { agent: {} } });
    const file = join(dir, 'workflows', 'release-notes.workflow.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ name: 'Release notes' });

    const saved = await lib.save({ ...wf, description: 'Notes for a release' });
    expect(saved.description).toBe('Notes for a release');
    await expect(lib.save({ ...lib.get('feature')!.workflow })).rejects.toThrow();

    const copy = await lib.duplicate('feature');
    expect(copy).toMatchObject({ builtin: false, name: 'Feature (copy)' });
    expect(copy.id).not.toBe('feature');

    // Names Windows reserves for devices never become file names.
    expect((await lib.create('Con')).id).toBe('con-workflow');
    await expect(lib.save({ ...wf, id: 'nul' })).rejects.toThrow('cannot be a file name on Windows');

    await lib.remove(wf.id);
    expect(lib.get(wf.id)).toBeUndefined();
    await expect(lib.remove('feature')).rejects.toThrow();
  });

  it('lists a broken file as a problem and imports a colliding id under a fresh one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oxy-wf-lib-'));
    const first = new WorkflowLibrary(dir, logger);
    await first.ready;
    await first.create('Mine');
    first.dispose();
    await writeFile(join(dir, 'workflows', 'broken.workflow.json'), '{ nope');
    lib = new WorkflowLibrary(dir, logger);
    await lib.ready;
    expect(lib.list().problems).toEqual([
      expect.objectContaining({ file: expect.stringContaining('broken') as string }),
    ]);
    const imported = await lib.importText(lib.exportText('mine'));
    expect(imported.id).not.toBe('mine');
    expect(lib.list().entries.filter((e) => !e.builtin)).toHaveLength(2);
  });
});
