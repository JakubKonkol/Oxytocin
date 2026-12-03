import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp, repoRoot } from './helpers/launch';
import { oxyTest, run, waitForTerminal } from './helpers/terminal';

const fakeClaude = join(repoRoot, 'tests/fixtures/agents/node_modules/@anthropic-ai/claude-code/cli.js');

test('the title bar opens settings and toggles the right sidebar', async () => {
  const { app, win } = await launchApp({ secondarySidebar: true });
  try {
    await waitForTerminal(win);
    await win.getByTestId('open-settings').click();
    await expect(win.getByTestId('settings-panel')).toBeVisible();

    const sidebar = win.getByTestId('secondary-sidebar');
    const toggle = win.getByTestId('toggle-secondary-sidebar');
    await expect(sidebar).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await toggle.click();
    await expect(sidebar).toHaveCount(0);
    await toggle.click();
    await expect(sidebar).toBeVisible();
    // Same default width as the left sidebar.
    const left = await win.getByTestId('sidebar').boundingBox();
    const right = await sidebar.boundingBox();
    expect(Math.round(right!.width)).toBe(Math.round(left!.width));
  } finally {
    await app.close();
  }
});

test('the scratchpad persists notes and sends them to the running agent', async () => {
  const claudeDir = await mkdtemp(join(tmpdir(), 'oxy-e2e-claude-'));
  const { app, win } = await launchApp({ env: { CLAUDE_CONFIG_DIR: claudeDir }, secondarySidebar: true });
  try {
    const id = await waitForTerminal(win);
    const input = win.getByTestId('scratchpad-input');
    const send = win.getByTestId('scratchpad-send');
    await input.fill('scratchpad prompt 42');
    await expect(send).toHaveAttribute('aria-disabled', 'true');

    await win.locator(`[data-terminal-id="${id}"] .xterm`).click();
    await run(win, `node "${fakeClaude}"`);
    await expect.poll(() => oxyTest(win).text(id)).toContain('fake-claude>');
    await expect(win.getByTestId('terminal-kind-badge')).toHaveText('AI AGENT', { timeout: 10_000 });

    // The only agent is the target.
    await expect(send).toHaveAttribute('aria-disabled', 'false');
    await send.click();
    await expect.poll(() => oxyTest(win).text(id)).toContain('fake-claude> scratchpad prompt 42');
    await expect.poll(() => oxyTest(win).activeTerminalId()).toBe(id);
    // Pasted, not submitted: the agent has not printed a new prompt yet.
    expect((await oxyTest(win).text(id)).trimEnd().endsWith('scratchpad prompt 42')).toBe(true);

    // The note is kept in ui-state.json.
    await expect
      .poll(async () => {
        const state = (await win.evaluate(() => window.oxy.invoke('ui:getState'))) as { scratchpad: { text: string } };
        return state.scratchpad.text;
      })
      .toBe('scratchpad prompt 42');
  } finally {
    await app.close();
  }
});

test('the scratchpad can be kept per project and shared again after a confirmation', async () => {
  const beta = await mkdtemp(join(tmpdir(), 'oxy-e2e-beta-'));
  const first = await launchApp({ secondarySidebar: true });
  const { userData } = first;
  const ids = async (win: typeof first.win) => {
    // By folder name: on Windows the temp path may be spelled differently (8.3 short names) than the project root.
    const list = (await win.evaluate(() => window.oxy.invoke('projects:list'))) as { id: string; rootPath: string }[];
    const isBeta = (p: { rootPath: string }) => basename(p.rootPath) === basename(beta);
    return { alpha: list.find((p) => !isBeta(p))!.id, beta: list.find(isBeta)!.id };
  };
  const activate = (win: typeof first.win, id: string) =>
    win.evaluate((projectId) => window.oxy.invoke('projects:setActive', { id: projectId }), id);
  try {
    const { win } = first;
    await waitForTerminal(win);
    await win.evaluate((path) => window.oxy.invoke('projects:add', { path }), beta);
    const p = await ids(win);
    await activate(win, p.alpha);
    const input = win.getByTestId('scratchpad-input');
    const shared = win.getByTestId('scratchpad-shared');
    await expect(shared).toBeChecked();
    await input.fill('shared notes');

    // Off: the current project keeps its text, the other one starts empty and keeps its own.
    await shared.uncheck();
    await expect(input).toHaveValue('shared notes');
    await activate(win, p.beta);
    await expect(input).toHaveValue('');
    await input.fill('beta notes');
    await activate(win, p.alpha);
    await expect(input).toHaveValue('shared notes');
    await input.fill('alpha notes');
    await expect
      .poll(
        async () =>
          ((await win.evaluate(() => window.oxy.invoke('ui:getState'))) as { scratchpad: unknown }).scratchpad,
      )
      .toMatchObject({ shared: false, projects: { [p.alpha]: 'alpha notes', [p.beta]: 'beta notes' } });
    // Quitting right after typing keeps the text (the debounced save is flushed).
    await input.fill('alpha notes!');
  } finally {
    await first.app.close();
  }

  // Kept across restarts.
  const { app, win } = await launchApp({ userData });
  try {
    await waitForTerminal(win);
    const p = await ids(win);
    const input = win.getByTestId('scratchpad-input');
    const shared = win.getByTestId('scratchpad-shared');
    await activate(win, p.beta);
    await expect(input).toHaveValue('beta notes');
    await expect(shared).not.toBeChecked();
    await activate(win, p.alpha);
    await expect(input).toHaveValue('alpha notes!');

    // Sharing again replaces the other project's scratchpad: asked first.
    await shared.click();
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toContainText('Share one scratchpad across projects?');
    await expect(dialog).toContainText('The scratchpad of');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(shared).not.toBeChecked();
    await activate(win, p.beta);
    await expect(input).toHaveValue('beta notes');
    await activate(win, p.alpha);

    await shared.click();
    await win.getByRole('alertdialog').getByRole('button', { name: 'Share and replace' }).click();
    await expect(shared).toBeChecked();
    await activate(win, p.beta);
    await expect(input).toHaveValue('alpha notes!');
  } finally {
    await app.close();
  }
});

test('enter in a long scratchpad keeps the new line in view, also when it continues a list', async () => {
  const { app, win } = await launchApp({ secondarySidebar: true });
  try {
    await waitForTerminal(win);
    const input = win.getByTestId('scratchpad-input');
    await input.fill(Array.from({ length: 200 }, (_, i) => `- item ${i + 1}`).join('\n'));
    const scroll = () =>
      input.evaluate((el: HTMLTextAreaElement) => ({
        top: el.scrollTop,
        // Pixels of text below the visible part (0: scrolled to the bottom).
        below: el.scrollHeight - el.clientHeight - el.scrollTop,
        caretAtEnd: el.selectionEnd === el.value.length,
      }));

    // In the middle: the caret on the last visible line (moved there from the top, so it sits at the bottom edge).
    await input.evaluate((el: HTMLTextAreaElement) => {
      el.scrollTop = 0;
      const end = el.value.indexOf('\n', el.value.indexOf('- item 100'));
      el.setSelectionRange(end, end);
    });
    await input.press('End');
    const before = await scroll();
    expect(before.top).toBeGreaterThan(0);
    await input.press('Enter');
    await expect(input).toHaveValue(/- item 100\n- \n- item 101/);
    // The continued list item is a line below: scrolled to it.
    await expect.poll(async () => (await scroll()).top).toBeGreaterThan(before.top);

    // At the end: every new line, continued list item or plain text, keeps the textarea scrolled to the bottom.
    await input.press('Control+End');
    for (let i = 0; i < 3; i++) {
      await input.press('Enter');
      await expect.poll(scroll).toEqual(expect.objectContaining({ below: 0, caretAtEnd: true }));
      await input.pressSequentially(`next ${i}`);
      await expect.poll(scroll).toEqual(expect.objectContaining({ below: 0, caretAtEnd: true }));
    }
    await input.press('Enter');
    await input.press('Enter'); // An empty item ends the list.
    for (let i = 0; i < 3; i++) {
      await input.press('Enter');
      await input.pressSequentially(`plain ${i}`);
      await expect.poll(scroll).toEqual(expect.objectContaining({ below: 0, caretAtEnd: true }));
    }
    await expect(input).toHaveValue(/- next 2\n\nplain 0\nplain 1\nplain 2$/);
  } finally {
    await app.close();
  }
});
