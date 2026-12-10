import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * The run's working files inside the project (design.md §8.1):
 * `<project>/.oxy/workflows/runs/<runId>/{inputs,nodes/<key>/{assignment.md,in,out,scratch}}`.
 * The folder ignores itself (`.gitignore` with `*`) and never holds secrets (those live in Oxytocin's own folder).
 */

const README =
  'Temporary files of Oxytocin Workflows runs (assignments, inputs and outputs of agent nodes).\nRemoved automatically when a run ends; safe to delete.\n';

const inside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const validSegment = (s: string): boolean =>
  !!s && s !== '.' && s !== '..' && !/[\\/:*?"<>|]/.test(s) && !s.includes(String.fromCharCode(0));

/** Creates (or opens) nested folders under `root`, refusing links that lead outside it. */
export async function safeDir(root: string, segments: readonly string[], create = true): Promise<string> {
  let path = await realpath(root);
  for (const segment of segments) {
    if (!validSegment(segment)) throw new Error(`Invalid folder name: ${segment}`);
    const next = join(path, segment);
    if (create)
      await mkdir(next).catch((e: unknown) => {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      });
    const real = await realpath(next);
    if (!inside(path, real) || !(await lstat(real)).isDirectory())
      throw new Error(`${segment} leads outside the project`);
    path = real;
  }
  return path;
}

/** The project-relative folder of a run (forward slashes: it is shown to agents). */
export const runRelDir = (runId: string): string => `.oxy/workflows/runs/${runId}`;
export const nodeRelDir = (runId: string, key: string): string => `${runRelDir(runId)}/nodes/${key}`;

export async function ensureRunDir(root: string, runId: string): Promise<string> {
  const wf = await safeDir(root, ['.oxy', 'workflows']);
  await writeFile(join(wf, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
  await writeFile(join(wf, 'README.md'), README, { flag: 'wx' }).catch(() => undefined);
  return safeDir(root, ['.oxy', 'workflows', 'runs', runId]);
}

export async function writeRunPointer(
  root: string,
  runId: string,
  info: { workflow: string; startedAt: number },
): Promise<void> {
  const dir = await ensureRunDir(root, runId);
  await writeFile(join(dir, 'run.json'), JSON.stringify({ runId, ...info }, null, 2));
}

/** A node's folder with `in/`, `out/` and `scratch/`. */
export async function ensureNodeDir(root: string, runId: string, key: string): Promise<string> {
  await ensureRunDir(root, runId);
  const dir = await safeDir(root, ['.oxy', 'workflows', 'runs', runId, 'nodes', key]);
  for (const sub of ['in', 'out', 'scratch']) await safeDir(dir, [sub]);
  return dir;
}

export async function writeNodeFile(
  root: string,
  runId: string,
  key: string,
  sub: 'in' | 'out' | '',
  name: string,
  content: string,
): Promise<string> {
  if (!validSegment(name)) throw new Error(`Invalid file name: ${name}`);
  const dir = await ensureNodeDir(root, runId, key);
  const folder = sub ? join(dir, sub) : dir;
  await writeFile(join(folder, name), content);
  return `${nodeRelDir(runId, key)}/${sub ? `${sub}/` : ''}${name}`;
}

/**
 * Reads a file an agent named (`outputs.<port>.path`): relative to the project or to its node folder, and it must
 * resolve inside the node folder. `undefined` when it is outside, missing or larger than `maxBytes`.
 */
export async function readNodeFile(
  root: string,
  runId: string,
  key: string,
  path: string,
  maxBytes: number,
): Promise<string | undefined> {
  try {
    const dir = await safeDir(root, ['.oxy', 'workflows', 'runs', runId, 'nodes', key], false);
    const normalized = path.replace(/\\/g, '/');
    const candidates = isAbsolute(path)
      ? [path]
      : [resolve(root, normalized), resolve(dir, normalized), resolve(dir, 'out', normalized)];
    for (const candidate of candidates) {
      const real = await realpath(candidate).catch(() => undefined);
      if (!real || !inside(dir, real)) continue;
      const s = await stat(real);
      if (!s.isFile() || s.size > maxBytes) return undefined;
      return await readFile(real, 'utf8');
    }
  } catch {
    // Missing folder or link outside: not readable.
  }
  return undefined;
}

/** Fallback outputs (`out/<port>.md`) of a node that stopped without submitting. */
export async function readFallbackOutputs(
  root: string,
  runId: string,
  key: string,
  ports: string[],
  maxBytes: number,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const port of ports) {
    const text = await readNodeFile(root, runId, key, `out/${port}.md`, maxBytes);
    if (text?.trim()) out[port] = text;
  }
  return out;
}

/** Removes a run's folder, then `runs/`, `workflows/` and `.oxy/` when nothing else is left in them. */
export async function removeRunDir(root: string, runId: string): Promise<void> {
  if (!validSegment(runId)) return;
  const oxy = join(root, '.oxy');
  const wf = join(oxy, 'workflows');
  const runs = join(wf, 'runs');
  const dir = join(runs, runId);
  try {
    const real = await realpath(dir);
    if (!inside(await realpath(root), real) || real.split(sep).at(-1) !== runId) return;
    await rm(real, { recursive: true, force: true });
  } catch {
    // Already gone.
  }
  await pruneEmpty(root);
}

async function pruneEmpty(root: string): Promise<void> {
  const oxy = join(root, '.oxy');
  const wf = join(oxy, 'workflows');
  const runs = join(wf, 'runs');
  if ((await readdir(runs).catch(() => ['x'])).length === 0) await rmdir(runs).catch(() => undefined);
  const left = await readdir(wf).catch(() => ['x']);
  if (left.every((f) => f === '.gitignore' || f === 'README.md')) await rm(wf, { recursive: true, force: true });
  if ((await readdir(oxy).catch(() => ['x'])).length === 0) await rmdir(oxy).catch(() => undefined);
}

/** Startup sweep: run folders that no kept run owns. */
export async function sweepOrphans(root: string, keep: ReadonlySet<string>): Promise<string[]> {
  const runs = join(root, '.oxy', 'workflows', 'runs');
  const names = await readdir(runs).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const name of names) {
    if (keep.has(name) || !validSegment(name)) continue;
    await rm(join(runs, name), { recursive: true, force: true }).catch(() => undefined);
    removed.push(name);
  }
  if (removed.length) await pruneEmpty(root);
  return removed;
}
