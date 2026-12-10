import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveDocument } from '../../src/main/services/workflows/workflow-service';

let root: string;
let outside: string;
const save = (template: string, overwrite = false, content = '# My Spec\n\nbody') =>
  saveDocument(root, { template, content, workflow: 'Spec only', overwrite, now: Date.UTC(2026, 11, 9) });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-save-')));
  outside = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-outside-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('Save to file', () => {
  it('fills the template, creates folders and numbers existing names', async () => {
    expect(await save('docs/specs/{{date}}-{{slug}}.md')).toBe('docs/specs/2026-12-09-my-spec.md');
    expect(await readFile(join(root, 'docs', 'specs', '2026-12-09-my-spec.md'), 'utf8')).toBe('# My Spec\n\nbody\n');
    expect(await save('docs/specs/{{date}}-{{slug}}.md')).toBe('docs/specs/2026-12-09-my-spec-2.md');
    expect(await save('docs/specs/{{date}}-{{slug}}.md')).toBe('docs/specs/2026-12-09-my-spec-3.md');
    // A dot in a folder name is not taken for the extension.
    expect(await save('my.dir/notes')).toBe('my.dir/notes');
    expect(await save('my.dir/notes')).toBe('my.dir/notes-2');
    expect(await save('docs/x.md', true, 'one')).toBe('docs/x.md');
    expect(await save('docs/x.md', true, 'two')).toBe('docs/x.md');
    expect(await readFile(join(root, 'docs', 'x.md'), 'utf8')).toBe('two\n');
  });

  it("refuses paths outside the project and Git's or Oxytocin's own folders", async () => {
    await expect(save('../x.md')).rejects.toThrow('not a path inside the project');
    await expect(save('/etc/x.md')).rejects.toThrow('not a path inside the project');
    await expect(save('C:/x.md')).rejects.toThrow('not a path inside the project');
    await expect(save('.git/hooks/pre-commit')).rejects.toThrow("Git's or Oxytocin's own folder");
    await expect(save('sub/.GIT/config')).rejects.toThrow("Git's or Oxytocin's own folder");
    await expect(save('.oxy/x.md')).rejects.toThrow("Git's or Oxytocin's own folder");
  });

  it.skipIf(process.platform === 'win32')('never follows a link out of the project', async () => {
    await symlink(outside, join(root, 'out'));
    await expect(save('out/deep/x.md')).rejects.toThrow('leads outside the project');
    // Nothing was created outside on the way.
    await expect(readFile(join(outside, 'deep', 'x.md'), 'utf8')).rejects.toThrow();
    await mkdir(join(root, 'docs'));
    await writeFile(join(outside, 'target.md'), 'keep\n');
    await symlink(join(outside, 'target.md'), join(root, 'docs', 'link.md'));
    await expect(save('docs/link.md', true)).rejects.toThrow('is not a regular file');
    expect(await readFile(join(outside, 'target.md'), 'utf8')).toBe('keep\n');
  });
});
