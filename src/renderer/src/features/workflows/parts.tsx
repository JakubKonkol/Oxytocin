import { lazy, Suspense, useEffect, useState } from 'react';
import type { FileDiffContent, ChangeStatus } from '@shared/domain/git';
import type { ChangedFile, PortValue } from '@shared/workflows/schema';
import { isDocumentType } from '@shared/workflows/types';
import { languageIdFor } from '@shared/utils/language';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { useSettingsStore } from '../../stores/settings-store';
import { BetaBadge, BetaNotice } from '../../ui/Beta';
import { EmptyState } from '../../ui/EmptyState';
import { STATUS_LETTERS, STATUS_TEXT_CLASS } from '../changes/tree-model';
import { Markdown } from '../ensemble/ui';
import { errorText } from './workflows-actions';

const DiffEditorView = lazy(() => import('../diff/DiffEditorView'));

export function WorkflowsBetaBadge() {
  return <BetaBadge feature="Workflows" testId="wf-beta-badge" />;
}

export function WorkflowsBetaNotice() {
  return (
    <BetaNotice id="workflows" feature="Workflows" testId="wf-beta-notice">
      It is experimental: the graph format and node set may still change, and agents may stall or need a nudge in their
      terminal. Watch running workflows and review their changes before you commit or merge them.
    </BetaNotice>
  );
}

const STATUS_BY_LETTER: Record<string, ChangeStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  T: 'typechange',
  U: 'conflicted',
};
export const changeStatusOf = (letter: string): ChangeStatus => STATUS_BY_LETTER[letter[0] ?? 'M'] ?? 'modified';

/** A CHANGESET: its files, and the diff of the selected one (against the changeset's base). */
export function ChangesetView({
  value,
  runId,
  execKey,
  port,
}: {
  value: PortValue;
  runId: string;
  execKey: string;
  port: string;
}) {
  const settings = useSettingsStore((s) => s.settings);
  const files = value.changeset?.files ?? [];
  const [selected, setSelected] = useState<ChangedFile | null>(null);
  const [loaded, setDiff] = useState<{ path: string; diff: FileDiffContent | { error: string } } | null>(null);
  const diff = loaded && loaded.path === selected?.path ? loaded.diff : null;
  useEffect(() => {
    if (!selected) return;
    let alive = true;
    ipc.invoke('workflows:fileDiff', { runId, key: execKey, port, path: selected.path }).then(
      (d) => {
        if (!alive) return;
        const status = changeStatusOf(selected.status);
        setDiff({
          path: selected.path,
          diff: {
            path: selected.path,
            status,
            original: status === 'added' ? null : d.original,
            modified: status === 'deleted' ? null : d.modified,
            languageId: languageIdFor(selected.path),
            binary: d.binary,
          },
        });
      },
      (e: unknown) => alive && setDiff({ path: selected.path, diff: { error: errorText(e) } }),
    );
    return () => {
      alive = false;
    };
  }, [selected, runId, execKey, port]);
  if (!files.length) return <div className="text-small text-fg-muted">No changed files.</div>;
  return (
    <div className="flex min-h-0 flex-col gap-2" data-testid="wf-changeset">
      <div className="text-small text-fg-secondary">
        {files.length} file{files.length === 1 ? '' : 's'} ·{' '}
        <span className="text-git-added">+{value.changeset?.stat.add ?? 0}</span>{' '}
        <span className="text-git-deleted">−{value.changeset?.stat.del ?? 0}</span>
      </div>
      <div className="flex flex-col">
        {files.map((f) => {
          const status = changeStatusOf(f.status);
          return (
            <button
              key={f.path}
              type="button"
              data-testid="wf-changeset-file"
              data-path={f.path}
              onClick={() => setSelected(selected?.path === f.path ? null : f)}
              className={cn(
                'flex w-full items-center gap-2 rounded-badge px-2 py-0.5 text-left',
                selected?.path === f.path ? 'bg-focus-tint' : 'hover:bg-card-hover',
              )}
            >
              <span className={cn('w-3 flex-none font-mono text-[11px]', STATUS_TEXT_CLASS[status])}>
                {STATUS_LETTERS[status]}
              </span>
              <span className="min-w-0 flex-1 truncate text-ui text-fg" title={f.path}>
                {f.path}
              </span>
              {f.overlapping && (
                <span className="text-[10px] text-warning" title="Already changed before the run started">
                  overlapping
                </span>
              )}
              {f.add !== undefined && <span className="font-mono text-[10px] text-git-added">+{f.add}</span>}
              {f.del !== undefined && <span className="font-mono text-[10px] text-git-deleted">−{f.del}</span>}
            </button>
          );
        })}
      </div>
      {selected && (
        <div className="h-80 flex-none overflow-hidden rounded-control border border-line" data-testid="wf-diff">
          {!diff ? null : 'error' in diff ? (
            <EmptyState className="h-full" title="The diff is not available" description={diff.error} />
          ) : diff.binary ? (
            <EmptyState className="h-full" title="Binary file" />
          ) : (
            <Suspense fallback={null}>
              <DiffEditorView
                panelId={`wf-${runId}-${execKey}-${port}`}
                content={diff}
                options={{
                  sideBySide: settings?.['git.diff.sideBySide'] ?? true,
                  ignoreWhitespace: settings?.['git.diff.ignoreWhitespace'] ?? false,
                  hideUnchanged: settings?.['git.diff.hideUnchangedRegions'] ?? true,
                }}
              />
            </Suspense>
          )}
        </div>
      )}
    </div>
  );
}

interface FindingLike {
  file?: string;
  line?: number;
  severity?: string;
  message?: string;
}

/** One port value: Markdown, text, files, a changeset, a verdict with findings. */
export function PortValueView({
  value,
  runId,
  execKey,
  port,
}: {
  value: PortValue;
  runId: string;
  execKey: string;
  port: string;
}) {
  const verdict = typeof value.meta?.['verdict'] === 'string' ? value.meta['verdict'] : undefined;
  const findings = Array.isArray(value.meta?.['findings']) ? (value.meta['findings'] as FindingLike[]) : [];
  if (value.type === 'CHANGESET' && value.changeset)
    return <ChangesetView value={value} runId={runId} execKey={execKey} port={port} />;
  return (
    <div className="flex flex-col gap-2">
      {verdict && (
        <div className="text-small">
          Verdict:{' '}
          <span
            data-testid="wf-verdict"
            className={cn('font-semibold', verdict === 'approve' ? 'text-success' : 'text-warning')}
          >
            {verdict}
          </span>
        </div>
      )}
      {findings.length > 0 && (
        <table className="w-full text-small" data-testid="wf-findings">
          <tbody>
            {findings.map((f, i) => (
              <tr key={i} className="border-b border-line-subtle align-top">
                <td className="w-16 py-0.5 pr-2 text-fg-muted">{f.severity ?? 'major'}</td>
                <td className="py-0.5 pr-2 font-mono text-fg-secondary">
                  {f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : ''}
                </td>
                <td className="py-0.5 text-fg">{f.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {value.content !== undefined && isDocumentType(value.type) ? (
        <Markdown text={value.content} className="text-ui" />
      ) : value.text !== undefined || value.content !== undefined ? (
        <pre className="font-mono text-small whitespace-pre-wrap text-fg">{value.text ?? value.content}</pre>
      ) : null}
      {value.files && (
        <ul className="font-mono text-small text-fg-secondary">
          {value.files.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
