import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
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

/** Opens the library sidebar once the panel knows its width (it starts collapsed in a narrow panel). */
async function showLibrary(panel: Locator): Promise<void> {
  await expect(panel).toHaveAttribute('data-measured', 'true');
  const toggle = panel.getByTestId('wf-sidebar-toggle');
  if ((await toggle.getAttribute('aria-pressed')) === 'false') await toggle.click();
  await expect(panel.getByTestId('wf-library')).toBeVisible();
}

const runs = (win: Page) => win.evaluate(() => window.oxy.invoke('workflows:runs', {})) as Promise<WorkflowRun[]>;

async function readLog(
  file: string,
): Promise<{ node: string; event: string; text?: string; round?: number; args?: string[]; configDir?: string }[]> {
  const text = await readFile(file, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { node: string; event: string; text?: string });
}

test('Workflows (beta): the Spec only workflow is edited with Ctrl+B, run with the scratchpad, answers a question, is revised at the approval and saves the spec', async () => {
  test.setTimeout(120_000);
  const repo = await gitRepo();
  const claude = await claudeConfigDir();
  const dir = await mkdtemp(join(tmpdir(), 'oxy-e2e-wf-'));
  const log = join(dir, 'agents.jsonl');
  // Settings → AI agents: Claude Code and an added account ("Work") that the Specs node runs on.
  const home = await mkdtemp(join(tmpdir(), 'oxy-e2e-wf-home-'));
  const accountHome = join(home, '.oxytocin', 'accounts', 'claude', 'work');
  const userData = await mkdtemp(join(tmpdir(), 'oxy-e2e-'));
  await writeFile(
    join(userData, 'ai-agents.json'),
    JSON.stringify({
      version: 1,
      detectedAt: Date.now(),
      agents: [
        {
          id: 'claude',
          name: 'Claude Code',
          command: 'claude',
          category: 'agent',
          accounts: [{ label: 'me@example.com', method: 'oauth' }],
        },
      ],
      accounts: [{ id: 'work', agent: 'claude', name: 'Work', home: accountHome, mode: 'isolated', createdAt: 1 }],
    }),
  );
  const { app, win } = await launchApp({
    project: repo,
    userData,
    secondarySidebar: true,
    env: {
      HOME: home,
      ...(process.platform === 'win32' ? { USERPROFILE: home } : {}),
      CLAUDE_CONFIG_DIR: claude.dir,
      FAKE_WORKFLOW_LOG: log,
      FAKE_WORKFLOW_SCRIPT: join(dir, 'script.json'),
    },
  });
  await writeFile(join(dir, 'script.json'), JSON.stringify({ Specs: [{ ask: 'CSV or XLSX?' }] }));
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
    await showLibrary(panel);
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

    // The agent picker lists the AI agents of Settings → AI agents, added accounts included.
    const agent = editor.getByTestId('wf-agent-specs');
    await expect(agent.locator('option')).toContainText([
      /^Workflow default · Claude Code \(me@example\.com\)/,
      'Claude Code (me@example.com)',
      'Claude Code · Work (not signed in)',
    ]);
    await agent.selectOption('ai:account:work');
    await expect(agent).toHaveValue('ai:account:work');

    // The run dialog asks for the input; the optional approval step is on; the node runs on the account.
    await editor.getByTestId('wf-run').click();
    const dialog = win.getByTestId('wf-run-dialog');
    await expect(dialog.getByTestId('wf-run-agent-specs')).toHaveValue('ai:account:work');
    await expect(dialog.getByTestId('wf-run-step-approve-spec')).toBeChecked();
    await dialog.getByTestId('wf-run-input-input').fill('Spec the CSV export of reports.');
    await dialog.getByTestId('wf-run-start').click();
    await expect(dialog).toBeHidden();

    // Run mode: the agent asks a question in the needs bar and gets the answer.
    const view = panel.getByTestId('wf-run-view');
    const question = view.locator('[data-testid="wf-need"][data-kind="question"]');
    await expect(question).toContainText('CSV or XLSX?', { timeout: 60_000 });
    await question.getByTestId('wf-need-answer').fill('CSV only');
    await question.getByTestId('wf-need-send').click();
    await expect(question).toBeHidden();
    await expect
      .poll(async () => (await readLog(log)).filter((e) => e.event === 'answer').map((e) => e.text ?? ''))
      .toContainEqual(expect.stringContaining('CSV only'));
    // The spec waits for approval; the document shows the brief with the scratchpad notes.
    await expect(view.locator('[data-testid="wf-need"][data-kind="approval"]')).toBeVisible({ timeout: 60_000 });
    await expect(view.locator('[data-testid="wf-node"][data-node-id="specs"]')).toHaveAttribute('data-status', 'done');
    // The status bar shows the active run and what it waits for.
    await expect(win.getByTestId('status-workflows')).toContainText('1 needs you');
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
    await expect(win.getByTestId('status-workflows')).toBeHidden();
    const specs = await readdir(join(repo, 'docs/specs'));
    expect(specs).toHaveLength(1);
    expect(await readFile(join(repo, 'docs/specs', specs[0]!), 'utf8')).toContain('## Requirements');
    const [run] = await runs(win);
    expect(run).toMatchObject({ status: 'done', workflow: { id: 'spec-only' } });
    expect(gitIn(repo, 'status', '--porcelain')).not.toContain('.oxy');
    // One agent session: the revision happened in the same process, on the added account's folder.
    const starts = (await readLog(log)).filter((e) => e.event === 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0]!.configDir).toBe(accountHome);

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

test('Workflows (beta): Review & fix is stopped and retried, loops review ⇄ fix on uncommitted changes and shows the fix as a diff', async () => {
  test.setTimeout(120_000);
  const repo = await gitRepo();
  await writeFile(join(repo, 'README.md'), '# Reports\n\nCSV export.\n');
  const claude = await claudeConfigDir();
  const dir = await mkdtemp(join(tmpdir(), 'oxy-e2e-wf-'));
  const log = join(dir, 'agents.jsonl');
  const script = join(dir, 'script.json');
  await writeFile(
    script,
    JSON.stringify({
      // The first review never submits: the user stops the run and retries it.
      Review: [{ skipSubmit: true }, { verdict: 'changes' }, { verdict: 'approve' }],
      Fix: [{ writeFile: 'fixed.txt' }],
    }),
  );
  const { app, win } = await launchApp({
    project: repo,
    env: { CLAUDE_CONFIG_DIR: claude.dir, FAKE_WORKFLOW_LOG: log, FAKE_WORKFLOW_SCRIPT: script },
  });
  try {
    await useFakeWorkflowClaude(win);
    await win.getByTestId('group-add').first().click();
    await win.getByTestId('add-tool-workflows').click();
    const panel = win.getByTestId('wf-panel');
    await showLibrary(panel);
    // The library's Run button opens the run dialog directly.
    const item = panel.locator('[data-testid="wf-library-item"][data-workflow-id="review-fix"]');
    await item.hover();
    await item.getByTestId('wf-library-run').click();
    const dialog = win.getByTestId('wf-run-dialog');
    // Commit is an optional step, off in this workflow.
    await expect(dialog.getByTestId('wf-run-step-commit')).not.toBeChecked();
    await dialog.getByTestId('wf-run-input-intent').fill('Document the CSV export.');
    await dialog.getByTestId('wf-run-start').click();

    const view = panel.getByTestId('wf-run-view');
    // Stop while the review works, then retry: the review starts again and resumes its Claude Code session.
    await expect
      .poll(async () => (await readLog(log)).some((e) => e.event === 'assignment' && e.node === 'Review'), {
        timeout: 60_000,
      })
      .toBe(true);
    await view.getByTestId('wf-run-stop').click();
    await win.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
    await expect(view).toHaveAttribute('data-status', 'stopped');
    await view.getByTestId('wf-run-retry').click();
    await expect(view).toHaveAttribute('data-status', 'done', { timeout: 90_000 });
    const starts = (await readLog(log)).filter((e) => e.event === 'start');
    expect(starts.some((e) => e.args?.includes('--resume'))).toBe(true);
    // Review asked for changes once, Fix changed a file, the second review approved.
    const review = view.locator('[data-testid="wf-node"][data-node-id="review"]');
    await expect(review.getByTestId('wf-node-status')).toContainText('#2');
    await expect(view.getByTestId('wf-group-iteration')).toHaveText('done');
    await expect(view.getByTestId('wf-results')).toContainText('Summary wrote this');
    expect(await readFile(join(repo, 'fixed.txt'), 'utf8')).toContain('written by Fix');
    expect(gitIn(repo, 'log', '--oneline').split('\n')).toHaveLength(1);
    const run = (await runs(win))[0]!;
    expect(run.executions['review#1']?.outputs['review']?.meta).toMatchObject({ verdict: 'changes' });
    expect(run.executions['review#2']?.outputs['review']?.meta).toMatchObject({ verdict: 'approve' });
    expect(run.loops['review-loop']).toMatchObject({ iteration: 2, done: true, exitReason: 'until' });

    // The fix's CHANGESET lists its file and opens its diff.
    await view.getByTestId('wf-results-close').click();
    await view.locator('[data-testid="wf-node"][data-node-id="fix"] .wf-node-title').click();
    const drawer = view.getByTestId('wf-drawer');
    await drawer.getByTestId('wf-drawer-tab-outputs').click();
    const file = drawer.locator('[data-testid="wf-changeset-file"][data-path="fixed.txt"]');
    await expect(file).toBeVisible();
    await file.click();
    await expect(drawer.getByTestId('wf-diff').locator('.monaco-diff-editor')).toBeVisible();
    await expect(drawer.getByTestId('wf-diff')).toContainText('written by Fix');
  } finally {
    await app.close();
  }
});

test('Workflows (beta): an edited built-in is saved as a copy; a new workflow is built from the palette and the node search, connected, saved and run', async () => {
  const { app, win } = await launchApp({ project: await gitRepo() });
  try {
    await win.getByTestId('group-add').first().click();
    await win.getByTestId('add-tool-workflows').click();
    const panel = win.getByTestId('wf-panel');
    await showLibrary(panel);
    // Editing a built-in and saving it creates your copy; the built-in stays as it was.
    await panel.locator('[data-testid="wf-library-item"][data-workflow-id="bugfix"]').click();
    const bugfix = panel.getByTestId('wf-editor');
    await expect(bugfix).toHaveAttribute('data-workflow-id', 'bugfix');
    const first = bugfix.getByTestId('wf-node').first();
    const nodeId = await first.getAttribute('data-node-id');
    await first.locator('.wf-node-title').click();
    await win.keyboard.press('Control+B');
    await win.keyboard.press('Control+S');
    await expect(bugfix.getByTestId('wf-editor-name')).toHaveText('Bugfix (copy)');
    await expect(bugfix).not.toHaveAttribute('data-workflow-id', 'bugfix');
    await expect(bugfix.locator(`[data-testid="wf-node"][data-node-id="${nodeId}"]`)).toHaveAttribute(
      'data-mode',
      'bypassed',
    );
    await panel.locator('[data-testid="wf-library-item"][data-workflow-id="bugfix"]').click();
    await expect(bugfix.locator(`[data-testid="wf-node"][data-node-id="${nodeId}"]`)).toHaveAttribute(
      'data-mode',
      'active',
    );

    await panel.getByTestId('wf-new').click();
    await win.getByTestId('dialog-answer').fill('Echo');
    await win.getByTestId('dialog-answer').press('Enter');
    const editor = panel.getByTestId('wf-editor');
    await expect(editor.getByTestId('wf-editor-name')).toHaveText('Echo');
    await expect(editor.getByTestId('wf-node')).toHaveCount(0);

    // The palette adds an Input; a double-click on the canvas searches for Show.
    await panel.getByTestId('wf-palette').getByRole('button', { name: '▸ Input' }).click();
    await panel.locator('[data-testid="wf-palette-item"][data-type="oxy.input"]').click();
    await expect(editor.getByTestId('wf-node')).toHaveCount(1);
    await editor.locator('.react-flow__pane').dblclick({ position: { x: 40, y: 40 } });
    await editor.getByTestId('wf-node-search-input').fill('show');
    await editor.getByTestId('wf-node-search-input').press('Enter');
    const show = editor.locator('[data-testid="wf-node"][data-node-type="oxy.show"]');
    await expect(show).toBeVisible();
    await expect(editor.getByTestId('wf-validation')).not.toHaveAttribute('data-errors', '0');

    // Drag from the Input's output to the Show's input.
    await editor.locator('.react-flow__controls-fitview').click();
    const from = await editor.locator('[data-node-type="oxy.input"] [data-testid="wf-port-out-brief"]').boundingBox();
    const to = await show.getByTestId('wf-port-in-value').boundingBox();
    await win.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
    await win.mouse.down();
    await win.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 8 });
    await win.mouse.up();
    await expect(editor.locator('.react-flow__edge')).toHaveCount(1);
    await expect(editor.getByTestId('wf-validation')).toHaveAttribute('data-errors', '0');

    // Ctrl+S saves it into the library.
    await editor.locator('.react-flow__pane').click({ position: { x: 20, y: 20 } });
    await win.keyboard.press('Control+S');
    await expect(editor.getByTestId('wf-dirty')).toBeHidden();
    const { entries } = (await win.evaluate(() => window.oxy.invoke('workflows:library', {}))) as {
      entries: { workflow: { name: string; nodes: unknown[]; links: { from: string[]; to: string[] }[] } }[];
    };
    const saved = entries.find((e) => e.workflow.name === 'Echo')!.workflow;
    expect(saved.nodes).toHaveLength(2);
    expect(saved.links).toEqual([expect.objectContaining({ from: ['input', 'brief'], to: ['show', 'value'] })]);

    // Running it needs no agent: the result shows the typed text.
    await win.keyboard.press('Control+Enter');
    const dialog = win.getByTestId('wf-run-dialog');
    await dialog.getByTestId('wf-run-input-input').fill('Hello from the run dialog');
    await dialog.getByTestId('wf-run-start').click();
    const view = panel.getByTestId('wf-run-view');
    await expect(view).toHaveAttribute('data-status', 'done');
    await expect(view.getByTestId('wf-results')).toContainText('Hello from the run dialog');
  } finally {
    await app.close();
  }
});
