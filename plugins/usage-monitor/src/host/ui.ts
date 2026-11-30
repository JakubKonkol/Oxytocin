import type { PluginContext, PluginView } from '@oxytocin/plugin-api';
import { DEFAULT_SIDEBAR_DISPLAY, SIDEBAR_LAYOUTS, type SidebarDisplay } from '../shared/sidebar-display';
import { withCodeMapUsage } from './code-map-usage';
import type { WorkerClient } from './worker-rpc';

/** `usage.sidebar.*`: what the sidebar card shows (its ⋯ menu and the dashboard's Settings tab change them). */
export const SIDEBAR_SETTINGS: Record<keyof SidebarDisplay, string> = {
  layout: 'usage.sidebar.layout',
  showToday: 'usage.sidebar.showToday',
  showBurnRate: 'usage.sidebar.showBurnRate',
  showLimits: 'usage.sidebar.showLimits',
  showSessions: 'usage.sidebar.showSessions',
  maxSessions: 'usage.sidebar.maxSessions',
  showProject: 'usage.sidebar.showProject',
};

/** The sidebar card's display options from the settings (invalid values fall back to the defaults). */
export function sidebarDisplay(get: (key: string) => unknown): SidebarDisplay {
  const flag = (k: keyof SidebarDisplay) => {
    const v = get(SIDEBAR_SETTINGS[k]);
    return typeof v === 'boolean' ? v : (DEFAULT_SIDEBAR_DISPLAY[k] as boolean);
  };
  const max = get(SIDEBAR_SETTINGS.maxSessions);
  const layout = get(SIDEBAR_SETTINGS.layout);
  return {
    layout: SIDEBAR_LAYOUTS.find((l) => l === layout) ?? DEFAULT_SIDEBAR_DISPLAY.layout,
    showToday: flag('showToday'),
    showBurnRate: flag('showBurnRate'),
    showLimits: flag('showLimits'),
    showSessions: flag('showSessions'),
    maxSessions:
      typeof max === 'number' && Number.isFinite(max)
        ? Math.max(1, Math.min(20, Math.round(max)))
        : DEFAULT_SIDEBAR_DISPLAY.maxSessions,
    showProject: flag('showProject'),
  };
}

/** `usage.*` settings the dashboard can edit (Sources / Pricing / Budgets tabs). */
export const EDITABLE_SETTINGS = [
  'usage.sources.claudeCode',
  'usage.sources.codex',
  'usage.sources.gemini',
  'usage.liveTelemetry.claudeCode',
  'usage.liveTelemetry.gemini',
  'usage.liveTelemetry.scope',
  'usage.costMode',
  'usage.billing.claudeCode',
  'usage.billing.codex',
  'usage.billing.gemini',
  'usage.pricing.autoUpdate',
  'usage.pricing.overrides',
  'usage.limits.claudeBlock',
  'usage.claudeLimits.statusLine',
  'usage.backfillDays',
  'usage.retentionDays',
  'usage.statusBar',
  'usage.weekStartsOn',
  ...Object.values(SIDEBAR_SETTINGS),
] as const;

export interface DashboardTarget {
  tab?: 'overview' | 'sessions' | 'budgets' | 'pricing' | 'sources';
  sessionId?: string;
}

const REFRESH_MS = 30_000;

interface SessionRowLike {
  sessionId: string;
  terminalId: string | null;
  firstEventAt: number | null;
  lastEventAt: number | null;
}

interface StatusModel {
  todayUsd: number;
  weekUsd: number;
  monthUsd: number;
  topProjects: { name: string; usd: number }[];
  approximate: boolean;
  activeSession: { costUsd: number; agent: string } | null;
  busy: boolean;
  subscriptionLimits?: { window: string; percent: number; resetsAt: number | null }[];
  subscriptionOnly?: boolean;
  tokens?: { today: number; week: number; month: number };
}

/** State of the Claude subscription limits (Pricing tab). */
export interface StatusLineStatus {
  enabled: boolean;
  /** Claude Code's settings run our status line script. */
  installed: boolean;
  settingsFile: string;
  /** Last reading of the limits. */
  observedAt: number | null;
  error: string | null;
}

export interface UiExtras {
  statusLineStatus?: () => Promise<StatusLineStatus>;
  repairStatusLine?: () => Promise<void>;
}

const usd = (v: number) => (v > 0 && v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`);

/** 1.24M tokens · 412k tokens · 950 tokens */
function tokenCount(n: number): string {
  const text =
    n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(2)}M`
      : n >= 10_000
        ? `${Math.round(n / 1000)}k`
        : n >= 1000
          ? `${(n / 1000).toFixed(1)}k`
          : String(Math.round(n));
  return `${text} tokens`;
}

const WINDOW_SHORT: Record<string, string> = { five_hour: '5h', seven_day: 'week', spend_limit: 'spend' };
const WINDOW_LONG: Record<string, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  spend_limit: 'Spend limit',
};

/** 45 min · 3h 20m · 2d 5h */
function inTime(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/**
 * The Usage Monitor's UI: sidebar card, dashboard panel, status bar item and
 * commands. Views are "dumb": the backend sends ready models and answers their requests from the worker.
 */
export function registerUi(ctx: PluginContext, client: WorkerClient, extras: UiExtras = {}): void {
  const { oxy } = ctx;
  const sidebars = new Set<PluginView>();
  const dashboards = new Set<PluginView>();
  // Oxytocin counts Code Map calls from its start: older sessions have no figure.
  const countingSince = Date.now();
  const execute = (id: string, ...args: unknown[]) => oxy.commands.execute(id, ...args);

  /** The worker's sidebar model plus the card's display options. */
  const sidebarModel = async () => ({
    ...(await client.request<Record<string, unknown>>('view.sidebar')),
    display: sidebarDisplay((k) => oxy.settings.get(k)),
    claudeStatusLine: (await extras.statusLineStatus?.()) ?? null,
  });
  const pushSidebars = async () => {
    const visible = [...sidebars].filter((v) => v.visible);
    if (visible.length === 0) return;
    const model = await sidebarModel();
    for (const v of visible) void v.postMessage({ type: 'model', model });
  };

  const status = oxy.ui.statusBarItem('usage.today');
  status.command = 'usage.openDashboard';
  const updateStatus = async () => {
    const mode = oxy.settings.get<string>('usage.statusBar') ?? 'today';
    if (mode === 'off') return status.hide();
    const m = await client.request<StatusModel>('view.status');
    const approx = m.approximate ? '≈' : '';
    const value = mode === 'activeSession' && m.activeSession ? m.activeSession.costUsd : m.todayUsd;
    const limits = m.subscriptionLimits ?? [];
    // Subscription billing only: API-equivalent costs mean nothing, tokens are shown instead.
    const costs = !(m.subscriptionOnly && m.tokens);
    // With a Claude subscription its limits matter more than the API-equivalent cost.
    const main =
      limits.length > 0
        ? limits.map((l) => `${WINDOW_SHORT[l.window] ?? l.window} ${l.percent}%`).join(' · ')
        : costs
          ? `${approx}${usd(value)}`
          : tokenCount(m.tokens!.today);
    status.text = `$(graph) ${main}${m.busy ? ' $(sync~spin)' : ''}`;
    const now = Date.now();
    status.tooltip = [
      ...limits.map(
        (l) =>
          `Claude ${(WINDOW_LONG[l.window] ?? l.window).toLowerCase()}: ${l.percent}%${l.resetsAt ? `, resets in ${inTime(l.resetsAt - now)}` : ''}`,
      ),
      ...(limits.length > 0 ? [''] : []),
      ...(costs
        ? [
            `Today: ${approx}${usd(m.todayUsd)}`,
            `This week: ${approx}${usd(m.weekUsd)}`,
            `This month: ${approx}${usd(m.monthUsd)}`,
            ...(m.topProjects.length > 0 ? ['', ...m.topProjects.map((p) => `${p.name}: ${usd(p.usd)}`)] : []),
          ]
        : [
            `Today: ${tokenCount(m.tokens!.today)}`,
            `This week: ${tokenCount(m.tokens!.week)}`,
            `This month: ${tokenCount(m.tokens!.month)}`,
          ]),
    ].join('\n');
    status.show();
  };

  const openDashboard = async (target: DashboardTarget = {}) => {
    await oxy.ui.openPanel('usage.dashboard', { params: target });
    for (const v of dashboards) void v.postMessage({ type: 'navigate', ...target });
  };

  const refresh = () => {
    void pushSidebars().catch(() => undefined);
    void updateStatus().catch(() => undefined);
  };
  client.onEvent((event, payload) => {
    if (event === 'changed') {
      refresh();
      for (const v of dashboards) void v.postMessage({ type: 'changed' });
    }
    if (event === 'progress')
      for (const v of [...sidebars, ...dashboards]) void v.postMessage({ type: 'progress', ...(payload as object) });
  });
  // Time-based values (burn rate, "live" windows, block reset) move without new events.
  const timer = setInterval(refresh, REFRESH_MS);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
  ctx.subscriptions.push(oxy.settings.onDidChange('usage.', refresh));
  refresh();

  const focusTerminal = ({ terminalId }: { terminalId: string }) =>
    oxy.commands.execute('oxytocin.terminal.focus', terminalId);

  ctx.subscriptions.push(
    oxy.ui.registerViewProvider('usage.sidebar', {
      resolve(view) {
        sidebars.add(view);
        view.onDidDispose(() => sidebars.delete(view));
        view.onDidChangeVisibility((visible) => {
          if (visible) void pushSidebars();
        });
        view.onRequest('model', sidebarModel);
        view.onRequest('refreshUsage', async () => {
          await client.request('usage.refresh');
          refresh();
        });
        view.onRequest('repairStatusLine', async () => {
          await extras.repairStatusLine?.();
          await client.request('usage.refresh');
          refresh();
        });
        view.onRequest<{ key: keyof SidebarDisplay; value: unknown }, void>('display.set', async ({ key, value }) => {
          const setting = Object.hasOwn(SIDEBAR_SETTINGS, key) ? SIDEBAR_SETTINGS[key] : undefined;
          if (!setting) throw new Error(`${String(key)} cannot be changed here`);
          await oxy.settings.update(setting, value);
        });
        view.onRequest('sources', () => client.request('dash.sources'));
        view.onRequest<DashboardTarget, void>('openDashboard', (target) => openDashboard(target ?? {}));
        view.onRequest('focusTerminal', focusTerminal);
        view.onRequest('refreshPricing', () => client.request('pricing.refresh'));
      },
    }),
    oxy.ui.registerPanelProvider('usage.dashboard', {
      resolve(view) {
        dashboards.add(view);
        view.onDidDispose(() => dashboards.delete(view));
        view.title = 'Usage';
        view.onRequest('refreshUsage', () => client.request('usage.refresh'));
        view.onRequest('overview', () => client.request('dash.overview'));
        view.onRequest('sessions', async (opts) => {
          const page = await client.request<{ rows: SessionRowLike[]; total: number }>('dash.sessions', opts);
          return { ...page, rows: await withCodeMapUsage(page.rows, execute, countingSince) };
        });
        view.onRequest<{ id: string }, unknown>('session', async ({ id }) => {
          const detail = await client.request<{ session: SessionRowLike } | null>('dash.session', { id });
          if (!detail) return detail;
          const [session] = await withCodeMapUsage([detail.session], execute, countingSince);
          return { ...detail, session };
        });
        view.onRequest('budgets', () => client.request('budgets.list'));
        view.onRequest('budget.save', (input) => client.request('budgets.save', input));
        view.onRequest<{ id: string }, unknown>('budget.delete', ({ id }) => client.request('budgets.delete', { id }));
        view.onRequest('pricing', () => client.request('dash.pricing'));
        view.onRequest('pricing.refresh', () => client.request('pricing.refresh'));
        view.onRequest('sources', () => client.request('dash.sources'));
        view.onRequest('statusLine', () => extras.statusLineStatus?.() ?? null);
        view.onRequest('repairStatusLine', () => extras.repairStatusLine?.());
        view.onRequest('settings', () => Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, oxy.settings.get(k)])));
        view.onRequest<{ key: string; value: unknown }, void>('settings.set', async ({ key, value }) => {
          if (!(EDITABLE_SETTINGS as readonly string[]).includes(key)) throw new Error(`${key} cannot be changed here`);
          await oxy.settings.update(key, value);
        });
        view.onRequest('focusTerminal', focusTerminal);
        view.onRequest('projects', async () => (await oxy.projects.list()).map((p) => ({ id: p.id, name: p.name })));
      },
    }),
    oxy.commands.register('usage.openDashboard', (target?: unknown) =>
      openDashboard(typeof target === 'object' && target !== null ? target : {}),
    ),
    // For Oxytocin's Ensemble: cost and tokens per agent of a task (groups of session and terminal ids).
    oxy.commands.register('oxytocin.usage-monitor.totals', (arg: unknown) => {
      const groups = typeof arg === 'object' && arg !== null ? (arg as { groups?: unknown }).groups : undefined;
      return client.request('usage.totals', { groups: Array.isArray(groups) ? groups : [] });
    }),
    oxy.commands.register('usage.refreshPricing', async () => {
      const result = await client.request<string>('pricing.refresh');
      void oxy.ui.showNotification({
        level: result === 'failed' ? 'warning' : 'info',
        message: result === 'failed' ? 'Prices could not be refreshed' : 'Prices are up to date',
      });
    }),
  );
}
