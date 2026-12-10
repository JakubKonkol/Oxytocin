import { type FSWatcher, watch } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { OxyError } from '@shared/errors';
import type { Logger } from '@shared/logging/logger';
import type { Disposable } from '@shared/utils/disposable';
import { Emitter } from '@shared/utils/emitter';
import { BUILTIN_WORKFLOWS } from '@shared/workflows/builtin-workflows';
import { WORKFLOW_ID_PATTERN, type Workflow, WorkflowSchema } from '@shared/workflows/schema';
import { writeFileAtomic } from '../storage/atomic-write';

/**
 * The workflow library (design.md §8.2): the built-in workflows (read-only) and the user's in
 * `<dir>/workflows/<id>.workflow.json`. Files edited outside Oxytocin are picked up by a watcher.
 */

export interface LibraryEntry {
  workflow: Workflow;
  builtin: boolean;
}

export interface LibraryProblem {
  file: string;
  error: string;
}

const FILE_SUFFIX = '.workflow.json';

/** Names Windows reserves for devices, with any extension (`con.workflow.json` cannot be created). */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

const slug = (s: string): string => {
  const id =
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'workflow';
  return RESERVED.test(id) ? `${id}-workflow` : id;
};

export class WorkflowLibrary implements Disposable {
  private user = new Map<string, Workflow>();
  private problems: LibraryProblem[] = [];
  private watcher: FSWatcher | undefined;
  private disposed = false;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly changeEmitter = new Emitter<void>();
  readonly onDidChange = this.changeEmitter.event;
  readonly ready: Promise<void>;

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.ready = this.load().then(() => this.startWatching());
  }

  get workflowsDir(): string {
    return join(this.dir, 'workflows');
  }

  private async load(): Promise<void> {
    const files = await readdir(this.workflowsDir).catch(() => [] as string[]);
    const user = new Map<string, Workflow>();
    const problems: LibraryProblem[] = [];
    for (const file of files.filter((f) => f.endsWith(FILE_SUFFIX))) {
      try {
        const parsed = WorkflowSchema.safeParse(JSON.parse(await readFile(join(this.workflowsDir, file), 'utf8')));
        if (!parsed.success)
          throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
        const wf = { ...parsed.data, builtin: false };
        if (BUILTIN_WORKFLOWS.some((b) => b.id === wf.id)) throw new Error(`"${wf.id}" is a built-in workflow's id`);
        user.set(wf.id, wf);
      } catch (e) {
        problems.push({ file, error: e instanceof Error ? e.message : String(e) });
      }
    }
    this.user = user;
    this.problems = problems;
  }

  private startWatching(): void {
    void mkdir(this.workflowsDir, { recursive: true })
      .then(() => {
        if (this.disposed) return;
        try {
          const watcher = watch(this.workflowsDir, () => this.scheduleReload());
          this.watcher = watcher;
          // The folder was removed or moved: watch it again once it exists (mkdir above recreates it).
          watcher.on('error', () => {
            watcher.close();
            if (this.watcher === watcher) this.watcher = undefined;
            if (!this.disposed) setTimeout(() => this.disposed || this.startWatching(), 2000);
          });
        } catch (e) {
          this.logger.warn('Watching the workflow library failed', e);
        }
      })
      .catch(() => undefined);
  }

  private scheduleReload(): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      void this.load().then(() => this.changeEmitter.fire());
    }, 250);
  }

  list(): { entries: LibraryEntry[]; problems: LibraryProblem[] } {
    const entries: LibraryEntry[] = [
      ...BUILTIN_WORKFLOWS.map((workflow) => ({ workflow, builtin: true })),
      ...[...this.user.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((workflow) => ({ workflow, builtin: false })),
    ];
    return { entries, problems: this.problems };
  }

  get(id: string): LibraryEntry | undefined {
    const builtin = BUILTIN_WORKFLOWS.find((w) => w.id === id);
    if (builtin) return { workflow: builtin, builtin: true };
    const user = this.user.get(id);
    return user ? { workflow: user, builtin: false } : undefined;
  }

  private freshId(base: string): string {
    const taken = (id: string) => this.user.has(id) || BUILTIN_WORKFLOWS.some((w) => w.id === id);
    const root = slug(base);
    if (!taken(root)) return root;
    for (let i = 2; ; i++) {
      const id = `${root.slice(0, 58)}-${i}`;
      if (!taken(id)) return id;
    }
  }

  /** Saves a user workflow. A built-in workflow is never overwritten: give it a new id (`duplicate`). */
  async save(input: unknown): Promise<Workflow> {
    const parsed = WorkflowSchema.safeParse(input);
    if (!parsed.success)
      throw new OxyError(
        'INVALID',
        `The workflow is not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    if (BUILTIN_WORKFLOWS.some((w) => w.id === parsed.data.id))
      throw new OxyError('INVALID', 'Built-in workflows are read-only: duplicate it to edit a copy.');
    if (RESERVED.test(parsed.data.id))
      throw new OxyError('INVALID', `"${parsed.data.id}" cannot be a file name on Windows: choose another id.`);
    const previous = this.user.get(parsed.data.id);
    const wf: Workflow = {
      ...parsed.data,
      builtin: false,
      createdAt: previous?.createdAt || parsed.data.createdAt || this.now(),
      updatedAt: this.now(),
    };
    await this.write(wf);
    return wf;
  }

  private async write(wf: Workflow): Promise<void> {
    await mkdir(this.workflowsDir, { recursive: true });
    await writeFileAtomic(join(this.workflowsDir, `${wf.id}${FILE_SUFFIX}`), JSON.stringify(wf, null, 2) + '\n');
    this.user.set(wf.id, wf);
    this.changeEmitter.fire();
  }

  async create(name: string): Promise<Workflow> {
    const wf = WorkflowSchema.parse({
      format: 'oxytocin.workflow',
      v: 1,
      id: this.freshId(name),
      name: name.trim().slice(0, 80) || 'New workflow',
      description: '',
      defaults: { agent: { launch: 'claude-code' } },
      settings: {},
      nodes: [],
      links: [],
      createdAt: this.now(),
      updatedAt: this.now(),
    });
    await this.write(wf);
    return wf;
  }

  async duplicate(id: string, name?: string): Promise<Workflow> {
    const source = this.get(id);
    if (!source) throw new OxyError('NOT_FOUND', `Workflow ${id} not found`);
    const title = name?.trim() || `${source.workflow.name} (copy)`;
    const wf: Workflow = {
      ...structuredClone(source.workflow),
      id: this.freshId(source.builtin ? `${source.workflow.id}-custom` : title),
      name: title.slice(0, 80),
      builtin: false,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    await this.write(wf);
    return wf;
  }

  async remove(id: string): Promise<void> {
    if (!this.user.has(id)) throw new OxyError('NOT_FOUND', 'Only your own workflows can be deleted.');
    await rm(join(this.workflowsDir, `${id}${FILE_SUFFIX}`), { force: true });
    this.user.delete(id);
    this.changeEmitter.fire();
  }

  /** Imports a workflow file (a new id when it collides). */
  async importText(text: string): Promise<Workflow> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new OxyError('INVALID', 'The file is not JSON.');
    }
    const parsed = WorkflowSchema.safeParse(json);
    if (!parsed.success) throw new OxyError('INVALID', 'The file is not an Oxytocin workflow.');
    const given = WORKFLOW_ID_PATTERN.test(parsed.data.id) ? parsed.data.id : 'imported';
    const id = RESERVED.test(given) ? `${given}-workflow` : given;
    const wf: Workflow = {
      ...parsed.data,
      id: this.user.has(id) || BUILTIN_WORKFLOWS.some((w) => w.id === id) ? this.freshId(parsed.data.name) : id,
      builtin: false,
      updatedAt: this.now(),
    };
    await this.write(wf);
    return wf;
  }

  exportText(id: string): string {
    const entry = this.get(id);
    if (!entry) throw new OxyError('NOT_FOUND', `Workflow ${id} not found`);
    return JSON.stringify({ ...entry.workflow, builtin: false }, null, 2) + '\n';
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.reloadTimer);
    this.watcher?.close();
    this.changeEmitter.dispose();
  }
}
