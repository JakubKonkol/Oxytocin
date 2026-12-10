import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { OxyError } from '@shared/errors';
import { runGit } from './exec';

/**
 * Git work of Workflows (design.md §6): snapshots of the working tree taken with a temporary index (the user's index,
 * stash and files are never touched), diffs between snapshot trees, and the check after a Commit node. Every call
 * runs with `--no-optional-locks` (runGit); nothing here takes git's locks.
 */

/** Pathspecs of every snapshot and diff: Oxytocin's own folder is never part of a run's changes. */
const OXY_EXCLUDE = [':(exclude,glob)**/.oxy/**'];

/** Diffs are read by Oxytocin, not shown in a terminal: no external diff tools, no textconv filters. */
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv'];

async function git(
  gitPath: string,
  cwd: string,
  args: string[],
  o: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
) {
  const r = await runGit(gitPath, args, { cwd, timeoutMs: o.timeoutMs ?? 60_000, ...(o.env ? { env: o.env } : {}) });
  return { code: r.code, out: r.stdout.toString('utf8'), err: r.stderr };
}

async function gitOk(
  gitPath: string,
  cwd: string,
  args: string[],
  o: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
) {
  const r = await git(gitPath, cwd, args, o);
  if (r.code !== 0)
    throw new OxyError('UNAVAILABLE', `git ${args[0]} failed: ${(r.err || r.out).trim().slice(0, 800)}`);
  return r.out;
}

export interface SnapshotResult {
  /** The tree of the whole working tree (tracked + untracked, ignored files excluded, `.oxy` excluded). */
  tree: string;
  /** HEAD at the time of the snapshot (null in a repository without commits). */
  head: string | null;
  /** The tree of HEAD (the empty tree without commits). */
  headTree: string;
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Snapshot of the working tree: the real index is copied (its stat cache keeps unchanged files from being rehashed),
 * `add -A` runs against the copy, `write-tree` gives the tree. The copy is removed.
 */
export async function snapshot(o: { gitPath: string; cwd: string; tmpDir: string }): Promise<SnapshotResult> {
  const top = resolve((await gitOk(o.gitPath, o.cwd, ['rev-parse', '--show-toplevel'])).trim());
  const indexPath = (await gitOk(o.gitPath, top, ['rev-parse', '--git-path', 'index'])).trim();
  const realIndex = isAbsolute(indexPath) ? indexPath : join(top, indexPath);
  await mkdir(o.tmpDir, { recursive: true });
  const tmp = join(o.tmpDir, `${randomUUID()}.index`);
  try {
    await copyFile(realIndex, tmp).catch(() => undefined);
    const env = { GIT_INDEX_FILE: tmp };
    const add = ['add', '-A', '--', ':/', ...OXY_EXCLUDE];
    // A file that vanishes while `add` scans (an editor's temp file, a build, a running agent) fails the call:
    // the next attempt sees the tree without it.
    for (let attempt = 1; ; attempt++) {
      const r = await git(o.gitPath, top, add, { env, timeoutMs: 300_000 });
      if (r.code === 0) break;
      if (attempt === 3) throw new OxyError('UNAVAILABLE', `git add failed: ${(r.err || r.out).trim().slice(0, 800)}`);
    }
    const tree = (await gitOk(o.gitPath, top, ['write-tree'], { env })).trim();
    const head = await git(o.gitPath, top, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const headSha = head.code === 0 ? head.out.trim() : null;
    const headTree = headSha ? (await gitOk(o.gitPath, top, ['rev-parse', `${headSha}^{tree}`])).trim() : EMPTY_TREE;
    return { tree, head: headSha, headTree };
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export interface WorkflowChange {
  path: string;
  /** A (added), M (modified), D (deleted), R (renamed). */
  status: string;
  oldPath?: string;
  add?: number;
  del?: number;
}

const isOxyPath = (path: string) => path.split('/').includes('.oxy');

/** The changed files between two trees (paths relative to `cwd`, the project folder). */
export async function diffFiles(o: {
  gitPath: string;
  cwd: string;
  base: string;
  head: string;
}): Promise<WorkflowChange[]> {
  const range = [o.base, o.head];
  const [names, nums] = await Promise.all([
    gitOk(o.gitPath, o.cwd, ['diff', ...DIFF_FLAGS, '--relative', '-z', '--name-status', '-M', ...range]),
    gitOk(o.gitPath, o.cwd, ['diff', ...DIFF_FLAGS, '--relative', '-z', '--numstat', '-M', ...range]),
  ]);
  const files = new Map<string, WorkflowChange>();
  const parts = names.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const letter = code[0]!;
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[++i] ?? '';
      const path = parts[++i] ?? '';
      files.set(path, { path, status: letter === 'R' ? 'R' : 'A', oldPath });
    } else {
      const path = parts[++i] ?? '';
      files.set(path, { path, status: letter === 'A' || letter === 'D' ? letter : 'M' });
    }
  }
  const counts = nums.split('\0');
  for (let i = 0; i < counts.length; i++) {
    const line = counts[i];
    if (!line) continue;
    const [add, del, path] = line.split('\t');
    let file = path ?? '';
    if (file === '') {
      i++;
      file = counts[++i] ?? '';
    }
    const f = files.get(file);
    if (f && add !== '-') {
      f.add = Number(add);
      f.del = Number(del);
    }
  }
  return [...files.values()]
    .filter((f) => !isOxyPath(f.path) && (!f.oldPath || !isOxyPath(f.oldPath)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The unified diff between two trees, capped at `maxBytes` (paths relative to `cwd`). A diff too large to read at
 * all is reported as truncated with a note; any other failure throws (an empty patch would read as "no changes").
 */
export async function diffPatch(o: {
  gitPath: string;
  cwd: string;
  base: string;
  head: string;
  maxBytes: number;
}): Promise<{ patch: string; truncated: boolean }> {
  const maxBuffer = Math.max(o.maxBytes * 4, 4 * 1024 * 1024);
  const r = await runGit(
    o.gitPath,
    ['diff', ...DIFF_FLAGS, '--relative', '-M', o.base, o.head, '--', '.', ...OXY_EXCLUDE],
    { cwd: o.cwd, timeoutMs: 60_000, maxBuffer },
  ).catch((e: unknown) => {
    if (e instanceof OxyError && e.code === 'INTERNAL') return null;
    throw e;
  });
  if (!r)
    return {
      patch: `[The diff is larger than ${Math.round(maxBuffer / 1024 / 1024)} MB and is not shown; read the files instead.]\n`,
      truncated: true,
    };
  if (r.code !== 0) throw new OxyError('UNAVAILABLE', `git diff failed: ${r.stderr.trim().slice(0, 800)}`);
  // The cap counts bytes; the cut is moved back to the start of a UTF-8 character.
  if (r.stdout.length <= o.maxBytes) return { patch: r.stdout.toString('utf8'), truncated: false };
  let end = o.maxBytes;
  while (end > 0 && (r.stdout[end]! & 0xc0) === 0x80) end--;
  return { patch: `${r.stdout.subarray(0, end).toString('utf8')}\n[… diff truncated]\n`, truncated: true };
}

/** A file's text in a tree (path relative to `cwd`; null: missing, binary or too large). */
export async function fileInTree(o: {
  gitPath: string;
  cwd: string;
  tree: string;
  path: string;
  maxBytes: number;
}): Promise<string | null> {
  const spec = `${o.tree}:./${o.path}`;
  const size = await git(o.gitPath, o.cwd, ['cat-file', '-s', spec]);
  if (size.code !== 0 || Number(size.out.trim()) > o.maxBytes) return null;
  const r = await runGit(o.gitPath, ['cat-file', '--filters', spec], { cwd: o.cwd, timeoutMs: 20_000 });
  if (r.code !== 0 || r.stdout.subarray(0, 8192).includes(0)) return null;
  const text = r.stdout.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The tree of a ref, or of the merge base of HEAD and a ref. */
export async function refTree(o: { gitPath: string; cwd: string; ref: string; mergeBase: boolean }): Promise<string> {
  // The ref can come from an agent's output: it is never read as an option.
  if (o.ref.startsWith('-') || /[\s\0]/.test(o.ref)) throw new OxyError('INVALID', `Not a Git ref: ${o.ref}`);
  let commit = o.ref;
  if (o.mergeBase) commit = (await gitOk(o.gitPath, o.cwd, ['merge-base', 'HEAD', o.ref])).trim();
  return (await gitOk(o.gitPath, o.cwd, ['rev-parse', '--verify', `${commit}^{tree}`])).trim();
}

export interface CommitCheck {
  ok: boolean;
  error?: string;
  sha?: string;
  message?: string;
  files?: string[];
}

/**
 * After a Commit node: HEAD moved by exactly one commit whose parent is the old HEAD, and it contains only allowed
 * files (paths relative to `cwd`).
 */
export async function commitCheck(o: {
  gitPath: string;
  cwd: string;
  oldHead: string | null;
  allowed: string[];
}): Promise<CommitCheck> {
  const head = await git(o.gitPath, o.cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const sha = head.code === 0 ? head.out.trim() : null;
  if (!sha || sha === o.oldHead) return { ok: false, error: 'No new commit was made.' };
  const parents = (await gitOk(o.gitPath, o.cwd, ['rev-list', '--parents', '-n', '1', sha]))
    .trim()
    .split(/\s+/)
    .slice(1);
  if (o.oldHead ? parents.length !== 1 || parents[0] !== o.oldHead : parents.length !== 0)
    return {
      ok: false,
      sha,
      error: 'HEAD moved by more than one commit, or the commit is not on top of the previous HEAD (amend, rebase?).',
    };
  // The commit is checked across the whole repository: in a project subfolder, a file committed outside the folder
  // is not one of the run's changes either. Paths are made relative to the project for the report.
  const prefix = (await gitOk(o.gitPath, o.cwd, ['rev-parse', '--show-prefix'])).trim();
  const files = (
    await gitOk(o.gitPath, o.cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', sha])
  )
    .split('\0')
    .filter(Boolean)
    .map((f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : prefix ? `/${f}` : f));
  const message = (await gitOk(o.gitPath, o.cwd, ['log', '-1', '--format=%B', sha])).trim();
  const allowed = new Set(o.allowed);
  const extra = files.filter((f) => !allowed.has(f));
  if (extra.length)
    return {
      ok: false,
      sha,
      message,
      files,
      error: `The commit contains files that are not the run's changes: ${extra.slice(0, 10).join(', ')}`,
    };
  return { ok: true, sha, message, files };
}

/** HEAD's commit (null without commits) and whether the folder is a repository. */
export async function headOf(o: {
  gitPath: string;
  cwd: string;
}): Promise<{ isRepo: boolean; head: string | null; branch: string | null }> {
  const top = await git(o.gitPath, o.cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { isRepo: false, head: null, branch: null };
  const [head, branch] = await Promise.all([
    git(o.gitPath, o.cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(o.gitPath, o.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ]);
  return {
    isRepo: true,
    head: head.code === 0 ? head.out.trim() || null : null,
    branch: branch.code === 0 ? branch.out.trim() || null : null,
  };
}
