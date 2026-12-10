import { appendFile, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '@shared/logging/logger';
import { type RunEvent, type WorkflowRun, WorkflowRunSchema } from '@shared/workflows/schema';
import { writeFileAtomic } from '../storage/atomic-write';

const SAVE_DEBOUNCE_MS = 300;

/**
 * Workflow runs: `<dir>/runs/<runId>.json` (atomic, debounced) and `<dir>/runs/<runId>/` with the full timeline
 * (`events.jsonl`) and the agents' secret files (`agents/`: prompt files, MCP configs with tokens, 0600).
 */
export class WorkflowRunStore {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Map<string, WorkflowRun>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly appended = new Map<string, number>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
  ) {}

  get runsDir(): string {
    return join(this.dir, 'runs');
  }

  /** Temporary git index files of snapshots. */
  get tmpDir(): string {
    return join(this.dir, 'tmp');
  }

  privateDir(runId: string): string {
    return join(this.runsDir, runId);
  }

  async loadAll(): Promise<WorkflowRun[]> {
    const files = await readdir(this.runsDir).catch(() => [] as string[]);
    const out: WorkflowRun[] = [];
    for (const file of files.filter((f) => /^[\w-]+\.json$/.test(f))) {
      const path = join(this.runsDir, file);
      try {
        const parsed = WorkflowRunSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
        if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'invalid');
        out.push(parsed.data);
        this.appended.set(parsed.data.id, parsed.data.eventCount);
      } catch (e) {
        this.logger.warn(`Workflow run ${file} could not be read; moved aside`, e);
        await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => undefined);
      }
    }
    return out;
  }

  save(run: WorkflowRun): void {
    this.pending.set(run.id, run);
    if (this.timers.has(run.id)) return;
    this.timers.set(
      run.id,
      setTimeout(() => {
        this.timers.delete(run.id);
        void this.write(run.id);
      }, SAVE_DEBOUNCE_MS),
    );
  }

  private async write(id: string): Promise<void> {
    const previous = this.writing.get(id) ?? Promise.resolve();
    const next = previous.then(async () => {
      const run = this.pending.get(id);
      if (!run) return;
      this.pending.delete(id);
      try {
        await mkdir(this.runsDir, { recursive: true });
        await this.appendEvents(run);
        await writeFileAtomic(join(this.runsDir, `${id}.json`), JSON.stringify(run));
      } catch (e) {
        this.logger.error(`Saving workflow run ${id} failed`, e);
      }
    });
    this.writing.set(id, next);
    await next;
    if (this.writing.get(id) === next) this.writing.delete(id);
  }

  private async appendEvents(run: WorkflowRun): Promise<void> {
    const done = this.appended.get(run.id) ?? 0;
    const fresh: RunEvent[] = run.events.filter((e) => e.id > done);
    if (fresh.length === 0) return;
    await mkdir(this.privateDir(run.id), { recursive: true });
    await appendFile(
      join(this.privateDir(run.id), 'events.jsonl'),
      fresh.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
    this.appended.set(run.id, fresh.at(-1)!.id);
  }

  async flush(): Promise<void> {
    for (const [id, timer] of this.timers) {
      clearTimeout(timer);
      this.timers.delete(id);
      void this.write(id);
    }
    await Promise.all(this.writing.values());
  }

  /** Removes the agents' secret files of a run (tokens, prompts); the timeline stays. */
  async removeSecrets(runId: string): Promise<void> {
    await rm(join(this.privateDir(runId), 'agents'), { recursive: true, force: true }).catch(() => undefined);
  }

  async remove(runId: string): Promise<void> {
    clearTimeout(this.timers.get(runId));
    this.timers.delete(runId);
    this.pending.delete(runId);
    await this.writing.get(runId);
    this.writing.delete(runId);
    this.appended.delete(runId);
    await rm(join(this.runsDir, `${runId}.json`), { force: true });
    await rm(this.privateDir(runId), { recursive: true, force: true }).catch(() => undefined);
  }
}
