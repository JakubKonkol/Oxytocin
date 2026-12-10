import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commitCheck,
  diffFiles,
  diffPatch,
  fileInTree,
  headOf,
  refTree,
  snapshot,
} from '../../src/workspace-host/git/workflow-git';

let dir: string;
let tmp: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', windowsHide: true }).toString();
const snap = () => snapshot({ gitPath: 'git', cwd: dir, tmpDir: tmp });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-git-')));
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-tmp-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@e');
  await writeFile(join(dir, 'a.txt'), 'one\n');
  await writeFile(join(dir, 'old.txt'), 'rename me\nrename me\nrename me\n');
  await writeFile(join(dir, '.gitignore'), 'ignored.log\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(tmp, { recursive: true, force: true });
});

describe('workflow snapshots', () => {
  it('snapshots tracked, untracked and renamed files without touching the index; excludes ignored files and .oxy', async () => {
    const indexBefore = await readFile(join(dir, '.git', 'index'));
    const base = await snap();
    expect(base.head).not.toBeNull();
    expect(base.tree).toBe(base.headTree);

    await writeFile(join(dir, 'a.txt'), 'one\ntwo\n');
    await writeFile(join(dir, 'new.txt'), 'new\n');
    await writeFile(join(dir, 'ignored.log'), 'noise\n');
    git(dir, 'mv', 'old.txt', 'renamed.txt');
    await mkdir(join(dir, '.oxy', 'workflows'), { recursive: true });
    await writeFile(join(dir, '.oxy', 'workflows', 'x.md'), 'run file\n');
    const indexAfterMv = await readFile(join(dir, '.git', 'index'));

    const after = await snap();
    expect(after.tree).not.toBe(base.tree);
    // The real index is exactly as the user left it.
    expect(await readFile(join(dir, '.git', 'index'))).toEqual(indexAfterMv);
    expect(indexAfterMv).not.toEqual(indexBefore);
    // Only the user's own staged rename is in the index (the snapshot staged nothing).
    expect(git(dir, 'diff', '--cached', '--no-renames', '--name-only').trim().split('\n').sort()).toEqual([
      'old.txt',
      'renamed.txt',
    ]);

    const files = await diffFiles({ gitPath: 'git', cwd: dir, base: base.tree, head: after.tree });
    expect(files.map((f) => `${f.status}:${f.path}`)).toEqual(['M:a.txt', 'A:new.txt', 'R:renamed.txt']);
    expect(files.find((f) => f.path === 'a.txt')).toMatchObject({ add: 1, del: 0 });
    expect(files.find((f) => f.path === 'renamed.txt')?.oldPath).toBe('old.txt');

    const patch = await diffPatch({ gitPath: 'git', cwd: dir, base: base.tree, head: after.tree, maxBytes: 100_000 });
    expect(patch.patch).toContain('+two');
    expect(patch.patch).not.toContain('.oxy');
    expect(await fileInTree({ gitPath: 'git', cwd: dir, tree: after.tree, path: 'a.txt', maxBytes: 1000 })).toBe(
      'one\ntwo\n',
    );
    expect(await fileInTree({ gitPath: 'git', cwd: dir, tree: base.tree, path: 'new.txt', maxBytes: 1000 })).toBeNull();
    // No temporary index is left behind.
    expect((await stat(tmp)).isDirectory()).toBe(true);
    expect(await readdir(tmp)).toEqual([]);
  });

  it('works in a project subfolder (paths relative to the project)', async () => {
    await mkdir(join(dir, 'pkg'), { recursive: true });
    await writeFile(join(dir, 'pkg', 'x.ts'), 'x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'pkg');
    const sub = join(dir, 'pkg');
    const base = await snapshot({ gitPath: 'git', cwd: sub, tmpDir: tmp });
    await writeFile(join(sub, 'x.ts'), 'x\ny\n');
    await writeFile(join(dir, 'outside.txt'), 'o\n');
    const after = await snapshot({ gitPath: 'git', cwd: sub, tmpDir: tmp });
    const files = await diffFiles({ gitPath: 'git', cwd: sub, base: base.tree, head: after.tree });
    expect(files.map((f) => f.path)).toEqual(['x.ts']);
    expect(await refTree({ gitPath: 'git', cwd: sub, ref: 'HEAD', mergeBase: false })).toBe(base.headTree);
    // A ref from an agent's output is never read as an option.
    await expect(refTree({ gitPath: 'git', cwd: sub, ref: '--output=x', mergeBase: false })).rejects.toThrow(
      'Not a Git ref',
    );

    // A commit with a file outside the project folder is not the run's changes.
    const { head } = await headOf({ gitPath: 'git', cwd: sub });
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'both');
    const check = await commitCheck({ gitPath: 'git', cwd: sub, oldHead: head, allowed: ['x.ts'] });
    expect(check.ok).toBe(false);
    expect(check.files).toEqual(['/outside.txt', 'x.ts']);
    expect(check.error).toContain('/outside.txt');
  });

  it('caps a large diff at a character boundary and reports it as truncated', async () => {
    const base = await snap();
    await writeFile(join(dir, 'a.txt'), 'ż'.repeat(5000) + '\n');
    const after = await snap();
    const capped = await diffPatch({ gitPath: 'git', cwd: dir, base: base.tree, head: after.tree, maxBytes: 301 });
    expect(capped.truncated).toBe(true);
    expect(capped.patch).not.toContain('\uFFFD');
    expect(capped.patch).toContain('[… diff truncated]');
    // A tree that does not exist (e.g. collected by git gc) is an error, not an empty diff.
    await expect(
      diffPatch({ gitPath: 'git', cwd: dir, base: base.tree, head: 'f'.repeat(40), maxBytes: 1000 }),
    ).rejects.toThrow('git diff failed');
  });

  it('checks a Commit node: one new commit on the old HEAD with allowed files only', async () => {
    const { head } = await headOf({ gitPath: 'git', cwd: dir });
    expect(await commitCheck({ gitPath: 'git', cwd: dir, oldHead: head, allowed: ['a.txt'] })).toMatchObject({
      ok: false,
      error: 'No new commit was made.',
    });
    await writeFile(join(dir, 'a.txt'), 'changed\n');
    git(dir, 'commit', '-qam', 'feat: change a');
    const ok = await commitCheck({ gitPath: 'git', cwd: dir, oldHead: head, allowed: ['a.txt'] });
    expect(ok).toMatchObject({ ok: true, message: 'feat: change a', files: ['a.txt'] });

    await writeFile(join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', 'b.txt');
    git(dir, 'commit', '-qm', 'extra');
    const two = await commitCheck({ gitPath: 'git', cwd: dir, oldHead: head, allowed: ['a.txt', 'b.txt'] });
    expect(two.ok).toBe(false);
    const extra = await commitCheck({ gitPath: 'git', cwd: dir, oldHead: ok.sha!, allowed: ['a.txt'] });
    expect(extra.ok).toBe(false);
    expect(extra.error).toContain('b.txt');
  });

  it('reports a folder that is not a repository', async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'oxy-wf-plain-')));
    try {
      expect(await headOf({ gitPath: 'git', cwd: plain })).toEqual({ isRepo: false, head: null, branch: null });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});
