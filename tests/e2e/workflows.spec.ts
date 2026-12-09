import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { WorkflowRun } from '../../src/shared/workflows/schema';
import { claudeConfigDir, gitIn, gitRepo } from './helpers/ensemble';
import { launchApp, repoRoot } from './helpers/launch';
import { freePort } from './helpers/mcp';

const fakeWorkflowClaude = join(repoRoot, 'tests/fixtures/agents/node_modules/@anthropic-ai/claude-code/workflow.js');

/** Points agents at the fake Claude Code for workflows and the MCP server at a free port. */
async function useFakeWorkflowClaude(win: Page): Promise<void> {
  const port = await freePort();
  await win.evaluate(
    ([command, p]) =>
      window.oxy.invoke('settings:update', { 'ensemble.commands': { 'claude-code': command }, 'mcp.port': p }),
    [`node "${fakeWorkflowClaude}"`, port] as const,
  );
}

const runs = (win: Page) => win.evaluate(() => window.oxy.invoke('workflows:runs', {})) as Promise<WorkflowRun[]>;

async function readLog(file: string): Promise<{ node: string; event: string; text?: string; round?: number }[]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { node: string; event: string; text?: string });
}

test('Workflows (beta): the Spec only workflow is edited with Ctrl+B, run with the scratchpad, revised at the approval and saves the spec', async () => {
  test.setTimeout(120_000);
  const repo = await gitRepo();
  const claude = await claudeConfigDir();
  const dir = await mkdtemp(join(tmpdir(), 'oxy-e2e-wf-'));
  const log = join(dir, 'agents.jsonl');
  const { app, win } = await launchApp({
    project: repo,
    secondarySidebar: true,
    env: { CLAUDE_CONFIG_DIR: claude.dir, FAKE_WORKFLOW_LOG: log, FAKE_WORKFLOW_SCRIPT: join(dir, 'script.json') },
  });
  await writeFile(join(dir, 'script.json'), '{}');
  try {
    await useFakeWorkflowClaude(win);
    await win.getByTestId('scratchpad-input').fill('Notes: users want CSV export.');

    // The "+" menu opens the Workflows panel (beta) with the built-in library.
    await win.getByTestId('group-add').first().click();
    await win.getByTestId('add-tool-workflows').click();
    const panel = win.getByTestId('wf-panel');
    await expect(panel.getByTestId('wf-beta-badge')).toBeVisible();
    await expect(panel.getByTestId('wf-beta-notice')).toBeVisible();
    // The library sidebar starts collapsed when the panel is narrow (small screens).
    const toggle = panel.getByTestId('wf-sidebar-toggle');
    if ((await toggle.getAttribute('aria-pressed')) === 'false') await toggle.click();
    await panel.locator('[data-testid="wf-library-item"][data-workflow-id="spec-only"]').click();
    const editor = panel.getByTestId('wf-editor');
    await expect(editor).toHaveAttribute('data-workflow-id', 'spec-only');
    await expect(editor.getByTestId('wf-node')).toHaveCount(6);

    // Ctrl+B bypasses the selected node while the canvas has focus; Ctrl+Z undoes it; Revert drops the draft.
    const approve = editor.locator('[data-testid="wf-node"][data-node-id="approve-spec"]');
    await approve.locator('.wf-node-title').click();
    await win.keyboard.press('Control+B');
    await expect(approve).toHaveAttribute('data-mode', 'bypassed');
    await expect(approve.getByTestId('wf-node-mode')).toHaveText('Bypassed');
    await expect(editor.getByTestId('wf-dirty')).toBeVisible();
    await win.keyboard.press('Control+M');
    await expect(approve).toHaveAttribute('data-mode', 'muted');
    await win.keyboard.press('Control+Z');
    await expect(approve).toHaveAttribute('data-mode', 'bypassed');
    await editor.getByTestId('wf-revert').click();
    await expect(approve).toHaveAttribute('data-mode', 'active');
    await expect(editor.getByTestId('wf-dirty')).toBeHidden();
    await expect(editor.getByTestId('wf-validation')).toHaveAttribute('data-errors', '0');

    // The run dialog asks for the input; the optional approval step is on.
    await editor.getByTestId('wf-run').click();
    const dialog = win.getByTestId('wf-run-dialog');
    await expect(dialog.getByTestId('wf-run-step-approve-spec')).toBeChecked();
    await dialog.getByTestId('wf-run-input-input').fill('Spec the CSV export of reports.');
    await dialog.getByTestId('wf-run-start').click();
    await expect(dialog).toBeHidden();

    // Run mode: the spec waits for approval; the document shows the brief with the scratchpad notes.
    const view = panel.getByTestId('wf-run-view');
    await expect(view).toBeVisible();
    await expect(view.locator('[data-testid="wf-need"][data-kind="approval"]')).toBeVisible({ timeout: 60_000 });
    await expect(view.locator('[data-testid="wf-node"][data-node-id="specs"]')).toHaveAttribute('data-status', 'done');
    await view.getByTestId('wf-need-review').click();
    const approval = win.getByTestId('wf-approval');
    await expect(approval.getByTestId('wf-approval-document')).toContainText('Specs wrote this (round 1)');
    await expect(approval.getByTestId('wf-approval-document')).toContainText('Spec the CSV export of reports.');
    await expect(approval.getByTestId('wf-approval-document')).toContainText('users want CSV export');
    await approval.getByTestId('wf-approval-comment').fill('Add a requirement for the file name.');
    await approval.getByTestId('wf-approval-changes').click();
    await expect(approval).toBeHidden();

    // The same agent revises in its session; the approval asks again with the new document.
    await expect
      .poll(async () => (await readLog(log)).filter((e) => e.event === 'message').map((e) => e.text ?? ''))
      .toContainEqual(expect.stringContaining('Add a requirement for the file name.'));
    await expect(view.locator('[data-testid="wf-need"][data-kind="approval"]')).toBeVisible({ timeout: 60_000 });
    await view.getByTestId('wf-need-review').click();
    await expect(approval.getByTestId('wf-approval-document')).toContainText('round 2, revised');
    await approval.getByTestId('wf-approval-approve').click();

    // Done: the spec is saved into the project and shown as the result; the run's files are cleaned up.
    await expect(view).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
    await expect(view.getByTestId('wf-results')).toContainText('round 2, revised');
    const specs = await readdir(join(repo, 'docs/specs'));
    expect(specs).toHaveLength(1);
    expect(await readFile(join(repo, 'docs/specs', specs[0]!), 'utf8')).toContain('## Requirements');
    const [run] = await runs(win);
    expect(run).toMatchObject({ status: 'done', workflow: { id: 'spec-only' } });
    expect(gitIn(repo, 'status', '--porcelain')).not.toContain('.oxy');
    // One agent session: the revision happened in the same process.
    expect((await readLog(log)).filter((e) => e.event === 'start')).toHaveLength(1);

    // The drawer shows a node's outputs; the history lists the run.
    await view.getByTestId('wf-results-close').click();
    await view.locator('[data-testid="wf-node"][data-node-id="specs"] .wf-node-title').click();
    const drawer = view.getByTestId('wf-drawer');
    await drawer.getByTestId('wf-drawer-tab-outputs').click();
    await expect(drawer.getByTestId('wf-drawer-output')).toContainText('Acceptance criteria');
    await drawer.getByTestId('wf-drawer-close').click();
    await expect(panel.locator('[data-testid="wf-run-item"]')).toHaveCount(1);
    await view.getByTestId('wf-run-back').click();
    await expect(panel.getByTestId('wf-editor')).toBeVisible();
  } finally {
    await app.close();
  }
});
