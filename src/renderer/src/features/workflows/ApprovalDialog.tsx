import { FileCheck2 } from 'lucide-react';
import { useState } from 'react';
import type { Catalog } from '@shared/workflows/catalog';
import type { WorkflowRun } from '@shared/workflows/schema';
import { cn } from '../../lib/cn';
import { ipc } from '../../lib/ipc-client';
import { Button } from '../../ui/Button';
import { AppDialog } from '../../ui/Dialog';
import { Markdown } from '../ensemble/ui';
import { runTitle } from './run-model';
import { errorText } from './workflows-actions';

/** The document an approval waits on (its `document` input). */
export function approvalDocument(run: WorkflowRun, key: string): string {
  const x = run.executions[key];
  const v = x?.inputs['document']?.[0];
  return v?.content ?? v?.text ?? '';
}

/** Approve, request changes (sent to the producing agent) or reject a document (ui.md §11). */
export function ApprovalDialog({
  run,
  execKey,
  catalog: _catalog,
  onClose,
}: {
  run: WorkflowRun;
  execKey: string;
  catalog: Catalog;
  onClose: () => void;
}) {
  const original = approvalDocument(run, execKey);
  const [tab, setTab] = useState<'preview' | 'edit'>('preview');
  const [content, setContent] = useState(original);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const x = run.executions[execKey];
  const node = run.workflow.nodes.find((n) => n.id === x?.nodeId);
  const heading = node?.title || 'Approve the document';

  const decide = async (decision: 'approve' | 'changes' | 'reject') => {
    setBusy(true);
    setError(null);
    try {
      const r = await ipc.invoke('workflows:approve', {
        runId: run.id,
        key: execKey,
        decision,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(decision === 'approve' && content !== original ? { content } : {}),
      });
      if (r.error) {
        setError(r.error);
        setBusy(false);
        return;
      }
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <AppDialog
      testId="wf-approval"
      title={`${heading} — ${runTitle(run)}`}
      icon={<FileCheck2 size={16} className="text-warning" />}
      onClose={onClose}
      wide
      footer={
        <>
          <Button
            variant="danger"
            data-testid="wf-approval-reject"
            disabled={busy}
            onClick={() => void decide('reject')}
          >
            Reject
          </Button>
          <span className="min-w-0 flex-1 truncate text-small text-danger">{error}</span>
          <Button
            data-testid="wf-approval-changes"
            disabled={busy || !comment.trim()}
            title={comment.trim() ? undefined : 'Write what should change first'}
            onClick={() => void decide('changes')}
          >
            Request changes
          </Button>
          <Button
            variant="primary"
            data-testid="wf-approval-approve"
            disabled={busy}
            onClick={() => void decide('approve')}
          >
            Approve
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-1">
          {(['preview', 'edit'] as const).map((t) => (
            <button
              key={t}
              type="button"
              data-testid={`wf-approval-tab-${t}`}
              onClick={() => setTab(t)}
              className={cn(
                'rounded-badge px-2 py-0.5 text-small',
                tab === t ? 'bg-focus-tint text-fg' : 'text-fg-secondary hover:bg-card-hover',
              )}
            >
              {t === 'preview' ? 'Preview' : 'Edit'}
            </button>
          ))}
          <span className="flex-1" />
          {content !== original && <span className="text-small text-warning">edited by you</span>}
          <span className="text-small text-fg-muted">{(new Blob([content]).size / 1024).toFixed(1)} KB</span>
        </div>
        {tab === 'preview' ? (
          <div
            className="max-h-[50vh] min-h-40 overflow-auto rounded-control border border-line bg-card p-3"
            data-testid="wf-approval-document"
          >
            <Markdown text={content || '_(empty document)_'} />
          </div>
        ) : (
          <textarea
            data-testid="wf-approval-editor"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className="h-[50vh] resize-none rounded-control border border-line bg-input p-2 font-mono text-small text-fg"
          />
        )}
        <label className="flex flex-col gap-1">
          <span className="text-small text-fg-secondary">Comment (sent with “Request changes”)</span>
          <textarea
            data-testid="wf-approval-comment"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={3}
            className="resize-y rounded-control border border-line bg-input px-2 py-1.5 text-ui text-fg"
          />
        </label>
      </div>
    </AppDialog>
  );
}
