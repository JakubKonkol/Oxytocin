import { describe, expect, it, vi } from 'vitest';
import type { PluginContext, PluginView, ViewProvider } from '@oxytocin/plugin-api';
import { registerUi, sidebarDisplay } from './ui';
import type { WorkerClient } from './worker-rpc';

function setup(
  status: Record<string, unknown>,
  settings: Record<string, unknown> = {},
  requests: Record<string, unknown> = {},
  execute: (id: string, ...args: unknown[]) => Promise<unknown> = () => Promise.resolve(undefined),
) {
  const item = { text: '', tooltip: '', command: undefined as unknown, show: vi.fn(), hide: vi.fn(), dispose: vi.fn() };
  const providers = new Map<string, ViewProvider>();
  const commands = new Map<string, (...a: unknown[]) => unknown>();
  const update = vi.fn(() => Promise.resolve());
  const ctx = {
    subscriptions: [] as { dispose(): void }[],
    oxy: {
      ui: {
        statusBarItem: () => item,
        registerViewProvider: (id: string, p: ViewProvider) => (providers.set(id, p), { dispose: vi.fn() }),
        registerPanelProvider: (id: string, p: ViewProvider) => (providers.set(id, p), { dispose: vi.fn() }),
        openPanel: vi.fn(() => Promise.resolve()),
        showNotification: vi.fn(),
      },
      settings: { get: (k: string) => settings[k], update, onDidChange: () => ({ dispose: vi.fn() }) },
      commands: {
        register: (id: string, h: (...a: unknown[]) => unknown) => (commands.set(id, h), { dispose: vi.fn() }),
        execute: vi.fn(execute),
      },
      projects: { list: () => Promise.resolve([]) },
    },
  } as unknown as PluginContext;
  const client = {
    request: vi.fn((method: string) => Promise.resolve(method === 'view.status' ? status : (requests[method] ?? {}))),
    onEvent: vi.fn(() => () => undefined),
  } as unknown as WorkerClient;
  registerUi(ctx, client);
  return { item, providers, commands, update, ctx };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Usage Monitor UI glue', () => {
  it('shows today in the status bar with a tooltip and a spinner while busy', async () => {
    const s = setup({
      todayUsd: 4.823,
      weekUsd: 10,
      monthUsd: 20,
      topProjects: [{ name: 'api', usd: 3.1 }],
      approximate: true,
      activeSession: null,
      busy: true,
    });
    await flush();
    expect(s.item.text).toBe('$(graph) ≈$4.82 $(sync~spin)');
    expect(s.item.tooltip).toContain('This week: ≈$10.00');
    expect(s.item.tooltip).toContain('api: $3.10');
    expect(s.item.command).toBe('usage.openDashboard');
    expect(s.item.show).toHaveBeenCalled();
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('shows the Claude subscription limits instead of the cost when reported', async () => {
    const s = setup({
      todayUsd: 4.8,
      weekUsd: 10,
      monthUsd: 20,
      topProjects: [],
      approximate: true,
      activeSession: null,
      busy: false,
      subscriptionLimits: [
        { window: 'five_hour', percent: 24, resetsAt: Date.now() + 90 * 60_000 },
        { window: 'seven_day', percent: 41, resetsAt: null },
      ],
    });
    await flush();
    expect(s.item.text).toBe('$(graph) 5h 24% · week 41%');
    expect(s.item.tooltip).toMatch(
      /^Claude 5-hour limit: 24%, resets in 1h 30m\nClaude weekly limit: 41%\n\nToday: ≈\$4\.80/,
    );
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('shows tokens instead of API-equivalent costs with subscription billing only', async () => {
    const s = setup({
      todayUsd: 4.8,
      weekUsd: 10,
      monthUsd: 20,
      topProjects: [{ name: 'api', usd: 3.1 }],
      approximate: true,
      activeSession: null,
      busy: false,
      subscriptionLimits: [],
      subscriptionOnly: true,
      tokens: { today: 1_240_000, week: 12_500, month: 950 },
    });
    await flush();
    expect(s.item.text).toBe('$(graph) 1.24M tokens');
    expect(s.item.tooltip).toBe('Today: 1.24M tokens\nThis week: 13k tokens\nThis month: 950 tokens');
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('hides the item when turned off and only lets the dashboard change usage settings', async () => {
    const s = setup({ todayUsd: 1 }, { 'usage.statusBar': 'off' });
    await flush();
    expect(s.item.hide).toHaveBeenCalled();
    const handlers = new Map<string, (p: unknown) => unknown>();
    const view = {
      onDidDispose: vi.fn(),
      onDidChangeVisibility: vi.fn(),
      onRequest: (m: string, h: (p: unknown) => unknown) => handlers.set(m, h),
    } as unknown as PluginView;
    await s.providers.get('usage.dashboard')!.resolve(view);
    await handlers.get('settings.set')!({ key: 'usage.costMode', value: 'calculate' });
    expect(s.update).toHaveBeenCalledWith('usage.costMode', 'calculate');
    await expect(
      Promise.resolve(handlers.get('settings.set')!({ key: 'terminal.fontSize', value: 1 })),
    ).rejects.toThrow(/cannot be changed/);
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('adds the Code Map calls of the agent in the terminal to the dashboard sessions', async () => {
    const row = (sessionId: string, terminalId: string | null) => ({
      sessionId,
      terminalId,
      firstEventAt: Date.now() - 5000,
      lastEventAt: Date.now(),
    });
    const figure = { calls: 2, chars: 300, stale: 0, notOk: 0, errors: 0 };
    const execute = vi.fn((_id: string, arg: unknown) =>
      Promise.resolve({ [(arg as { ranges: { key: string }[] }).ranges[0]!.key]: figure }),
    );
    const s = setup(
      { todayUsd: 1 },
      {},
      {
        'dash.sessions': { rows: [row('a', 't1'), row('b', null)], total: 2 },
        'dash.session': { session: row('a', 't1'), events: [] },
      },
      execute,
    );
    const handlers = new Map<string, (p: unknown) => unknown>();
    const view = {
      onDidDispose: vi.fn(),
      onDidChangeVisibility: vi.fn(),
      onRequest: (m: string, h: (p: unknown) => unknown) => handlers.set(m, h),
    } as unknown as PluginView;
    await s.providers.get('usage.dashboard')!.resolve(view);
    const page = (await handlers.get('sessions')!({})) as {
      rows: { sessionId: string; codeMap: unknown }[];
      total: number;
    };
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => [r.sessionId, r.codeMap])).toEqual([
      ['a', figure],
      ['b', null],
    ]);
    expect(execute).toHaveBeenCalledWith('oxytocin.mcp.codeMapUsage', {
      ranges: [expect.objectContaining({ key: 'a', terminalId: 't1' })],
    });
    const detail = (await handlers.get('session')!({ id: 'a' })) as { session: { codeMap: unknown } };
    expect(detail.session.codeMap).toEqual(figure);
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('adds the display options to the sidebar model; the card can only change its own options', async () => {
    const s = setup({ todayUsd: 1 }, { 'usage.sidebar.showSessions': false, 'usage.sidebar.maxSessions': 99 });
    const handlers = new Map<string, (p: unknown) => unknown>();
    const view = {
      onDidDispose: vi.fn(),
      onDidChangeVisibility: vi.fn(),
      onRequest: (m: string, h: (p: unknown) => unknown) => handlers.set(m, h),
    } as unknown as PluginView;
    await s.providers.get('usage.sidebar')!.resolve(view);
    const model = (await handlers.get('model')!(undefined)) as { display: Record<string, unknown> };
    expect(model.display).toMatchObject({ showSessions: false, showToday: true, maxSessions: 20 });
    await handlers.get('display.set')!({ key: 'showSessions', value: true });
    expect(s.update).toHaveBeenCalledWith('usage.sidebar.showSessions', true);
    await handlers.get('display.set')!({ key: 'layout', value: 'modern' });
    expect(s.update).toHaveBeenCalledWith('usage.sidebar.layout', 'modern');
    await expect(Promise.resolve(handlers.get('display.set')!({ key: 'constructor', value: 1 }))).rejects.toThrow(
      /cannot be changed/,
    );
    for (const d of s.ctx.subscriptions) d.dispose();
  });

  it('reads the display options with defaults for missing or invalid values', () => {
    expect(sidebarDisplay(() => undefined)).toEqual({
      layout: 'default',
      showToday: true,
      showBurnRate: true,
      showLimits: true,
      showSessions: true,
      maxSessions: 4,
      showProject: true,
    });
    expect(
      sidebarDisplay((k) =>
        k === 'usage.sidebar.showLimits' ? 'no' : k === 'usage.sidebar.maxSessions' ? 0 : undefined,
      ),
    ).toMatchObject({ showLimits: true, maxSessions: 1 });
    // A known layout is kept; anything else falls back to the default one.
    expect(sidebarDisplay((k) => (k === 'usage.sidebar.layout' ? 'rings' : undefined)).layout).toBe('rings');
    expect(sidebarDisplay((k) => (k === 'usage.sidebar.layout' ? 'fancy' : undefined)).layout).toBe('default');
  });
});
