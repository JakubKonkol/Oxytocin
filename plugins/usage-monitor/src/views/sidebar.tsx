import { useOxyView } from '@oxytocin/plugin-sdk/react';
import '@oxytocin/plugin-sdk/theme.css';
import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './shared/base.css';
import './sidebar.css';
import {
  agentName,
  clock,
  duration,
  level,
  shortModel,
  SOURCE_NAMES,
  STATE_LABELS,
  tokens,
  usd,
} from './shared/format';
import {
  DEFAULT_SIDEBAR_DISPLAY,
  SIDEBAR_LAYOUT_NAMES,
  SIDEBAR_LAYOUTS,
  type SidebarDisplay,
} from '../shared/sidebar-display';
import { LimitLayout } from './sidebar-limits';
import { limitGroups } from './shared/limits';
import type { LimitBar, LiveSession, Progress, SidebarModel, SourceStatus } from './shared/types';

const COMPACT_HEIGHT = 120;
/** A limit reading older than this gets its time ("as of 14:02"): no Claude Code session updated it since. */
const STALE_MS = 15 * 60 * 1000;

function Limit({ bar, now, testId, title }: { bar: LimitBar; now: number; testId: string; title?: string }) {
  return (
    <div data-testid={testId} title={title}>
      <div className="bar" data-level={level(bar.ratio)}>
        <span style={{ width: `${Math.min(100, Math.round(bar.ratio * 100))}%` }} />
      </div>
      <div className="limit-label">
        {bar.label}
        {bar.resetsAt ? ` · resets in ${duration(bar.resetsAt - now)}` : ''}
        {bar.observedAt && (bar.kind === 'agent-limit' || now - bar.observedAt > STALE_MS)
          ? ` · as of ${clock(bar.observedAt)}`
          : ''}
      </div>
    </div>
  );
}

function useHeight(): number {
  const [height, setHeight] = useState(window.innerHeight);
  useEffect(() => {
    const onResize = () => setHeight(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return height;
}

function Session({
  s,
  now,
  onOpen,
  showCost,
  dense,
}: {
  s: LiveSession;
  now: number;
  onOpen: (s: LiveSession) => void;
  showCost: boolean;
  /** One line: the tokens, state and duration move to the tooltip (the Minimal layout). */
  dense?: boolean;
}) {
  const state = s.state ?? (now - s.lastEventAt < 60_000 ? 'working' : 'idle');
  const meta = `${tokens(s.tokens)} tokens · ${STATE_LABELS[state] ?? state} · ${duration(now - s.startedAt)}`;
  const action = s.terminalId ? 'Show terminal' : 'Show session details';
  return (
    <button
      type="button"
      className="session"
      data-testid="usage-session"
      onClick={() => onOpen(s)}
      title={dense ? `${meta}\n${action}` : action}
    >
      <div className="title">
        <span className="dot" data-state={state} />
        <span className="name">
          {agentName(s.agent)} · {shortModel(s.model)}
          {s.projectName ? ` · ${s.projectName}` : ''}
        </span>
        {showCost && <span className="mono">{usd(s.costUsd, { approx: s.approximate, unknown: s.unknownCost })}</span>}
      </div>
      {!dense && <div className="meta">{meta}</div>}
    </button>
  );
}

function MenuButton({ onClick }: { onClick: (e: React.MouseEvent) => void }) {
  return (
    <button type="button" className="icon" aria-label="Usage menu" title="More actions" onClick={onClick}>
      ⋯
    </button>
  );
}

/** Opens the dashboard's Settings tab (billing, subscription limits, prices). */
function SettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="icon"
      aria-label="Usage settings"
      title="Usage settings"
      data-testid="usage-settings"
      onClick={onClick}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
        />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  );
}

function Empty({ sources }: { sources: SourceStatus | null }) {
  return (
    <div className="empty" data-testid="usage-empty">
      <div>
        No usage data yet. Start an agent (e.g. <code>claude</code>) in a terminal.
      </div>
      {sources && (
        <ul className="sources">
          {sources.collectors.map((c) => {
            const found = c.enabled && c.roots.some((r) => r.exists);
            return (
              <li key={c.source} className={found ? 'ok' : 'missing'}>
                {found ? '✓' : '✗'} {SOURCE_NAMES[c.source]} {found ? 'found' : 'not found'}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function App() {
  const view = useOxyView();
  const [model, setModel] = useState<SidebarModel | null>(null);
  const [refreshError, setRefreshError] = useState('');
  const [repairing, setRepairing] = useState(false);
  const [sources, setSources] = useState<SourceStatus | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const height = useHeight();

  useEffect(() => {
    if (!view) return;
    const off = view.onMessage((msg) => {
      const m = msg as { type: string; model?: SidebarModel } & Progress;
      if (m.type === 'model' && m.model) setModel(m.model);
      if (m.type === 'progress') setProgress(m.done >= m.total ? null : m);
    });
    void view.request<SidebarModel>('model').then(setModel);
    return off;
  }, [view]);

  useEffect(() => {
    if (!view || !model || model.hasData) return;
    void view.request<SourceStatus>('sources').then(setSources);
  }, [view, model]);

  const openSession = useCallback(
    (s: LiveSession) => {
      if (!view) return;
      if (s.terminalId) void view.request('focusTerminal', { terminalId: s.terminalId });
      else void view.request('openDashboard', { tab: 'sessions', sessionId: s.sessionId });
    },
    [view],
  );

  const display = model?.display ?? DEFAULT_SIDEBAR_DISPLAY;
  const menu = async (e: React.MouseEvent) => {
    if (!view) return;
    const toggles: [keyof SidebarDisplay, string][] = [
      ['showToday', "today's cost"],
      ['showBurnRate', 'the cost per hour'],
      ['showLimits', 'limits'],
      ['showSessions', 'active sessions'],
      ['showProject', 'the project line'],
    ];
    const choice = await view.showContextMenu(
      [
        { id: 'dashboard', label: 'Open dashboard' },
        { id: 'refresh', label: 'Refresh usage data' },
        { id: 'pricing', label: 'Refresh pricing' },
        { id: 'settings', label: 'Settings' },
        { id: 'sources', label: 'Data sources' },
        { id: 'sep', label: '', separator: true },
        ...toggles.map(([key, label]) => ({
          id: `toggle:${key}`,
          label: `${display[key] ? 'Hide' : 'Show'} ${label}`,
        })),
        { id: 'sep2', label: '', separator: true },
        ...SIDEBAR_LAYOUTS.map((l) => ({
          id: `layout:${l}`,
          label: `${SIDEBAR_LAYOUT_NAMES[l]} layout${l === display.layout ? ' (current)' : ''}`,
          disabled: l === display.layout,
        })),
      ],
      { x: e.clientX, y: e.clientY },
    );
    if (choice === 'dashboard') void view.request('openDashboard', {});
    if (choice === 'refresh') {
      setRefreshError('');
      void view.request('refreshUsage').catch((e: unknown) => setRefreshError(String(e)));
    }
    if (choice === 'pricing') void view.request('refreshPricing');
    if (choice === 'settings') void view.request('openDashboard', { tab: 'pricing' });
    if (choice === 'sources') void view.request('openDashboard', { tab: 'sources' });
    if (choice?.startsWith('toggle:')) {
      const key = choice.slice('toggle:'.length) as keyof SidebarDisplay;
      void view.request('display.set', { key, value: !display[key] });
    }
    if (choice?.startsWith('layout:'))
      void view.request('display.set', { key: 'layout', value: choice.slice('layout:'.length) });
  };

  if (!model) return <div className="card muted">Loading…</div>;
  const compact = height < COMPACT_HEIGHT;
  const limit = model.limit;
  const trend = model.burnRate.trend === 'up' ? '▲' : model.burnRate.trend === 'down' ? '▼' : '';
  // Subscription billing only: API-equivalent costs (and today's totals) are left out.
  const showCost = !model.subscriptionOnly;
  const openSettings = () => void view?.request('openDashboard', { tab: 'pricing' });
  const actions = (
    <>
      <SettingsButton onClick={openSettings} />
      <MenuButton onClick={(e) => void menu(e)} />
    </>
  );
  const layout = display.layout ?? 'default';
  // Plan limits per account: a heading per account ("Claude (main)"), then its windows.
  const accountLimits = (model.accountLimits ?? []).map((group) => (
    <div
      key={`${group.agent}/${group.account}`}
      className="account-limits"
      data-testid="usage-account-limits"
      data-agent={group.agent}
      data-account={group.account}
    >
      <div className="account-label">{group.label}</div>
      {group.bars.map((bar) => (
        <Limit key={bar.window ?? bar.label} bar={bar} now={model.now} testId="usage-subscription-limit" />
      ))}
    </div>
  ));
  const hasPlanLimits = accountLimits.length > 0;
  return (
    <div className={`card${compact ? ' compact' : ''}`} data-testid="usage-card" data-layout={layout}>
      {refreshError && (
        <p role="alert" className="muted">
          {refreshError}
        </p>
      )}
      {model.claudeStatusLine?.enabled && !model.claudeStatusLine.installed && (
        <div className="empty" data-testid="usage-limits-disconnected">
          <span>Claude limit updates are disconnected: the status line configuration changed.</span>
          <button
            disabled={repairing}
            onClick={() => {
              setRepairing(true);
              setRefreshError('');
              void view
                ?.request('repairStatusLine')
                .catch((e: unknown) => setRefreshError(String(e)))
                .finally(() => setRepairing(false));
            }}
          >
            {repairing ? 'Repairing…' : 'Repair limit updates'}
          </button>
        </div>
      )}
      {!model.hasData || !showCost || !display.showToday ? (
        <div className="row head">
          {!showCost && (
            <span className="heading" data-testid="usage-plan-heading">
              {hasPlanLimits ? 'PLAN LIMITS' : 'SUBSCRIPTION'}
            </span>
          )}
          <span className="spacer" />
          <div className="head-actions">{actions}</div>
        </div>
      ) : (
        <div className="row head">
          <div className="head-main">
            <span className="secondary">Today</span>
            <span
              className="today-value mono"
              data-testid="usage-today"
              title={
                model.today.approximate
                  ? 'API-equivalent cost (subscription billing)'
                  : 'Calculated from tokens and prices'
              }
            >
              {usd(model.today.costUsd, { approx: model.today.approximate })}
            </span>
            {model.today.unknownCost && (
              <span
                className="unknown"
                title="Some models have no price yet — add their rates in the dashboard (Settings)"
              >
                +?
              </span>
            )}
            <span className="muted">· {tokens(model.today.tokens)} tokens</span>
            <span className="spacer" />
            {display.showBurnRate && (
              <span
                className="mono secondary hide-compact"
                data-testid="usage-burn-rate"
                title="Cost of the last 60 minutes"
              >
                {usd(model.burnRate.usdPerHour)}/h{' '}
                <span className={model.burnRate.trend === 'up' ? 'trend-up' : 'trend-down'}>{trend}</span>
              </span>
            )}
          </div>
          <div className="head-actions">{actions}</div>
        </div>
      )}
      {progress && (
        <div className="muted" data-testid="usage-progress">
          Indexing history… {Math.round((progress.done / Math.max(1, progress.total)) * 100)}%
        </div>
      )}
      {display.showLimits && layout === 'default' && accountLimits}
      {display.showLimits && layout !== 'default' && (
        <LimitLayout layout={layout} now={model.now} groups={limitGroups(model, model.hasData)} />
      )}
      {display.showLimits && !showCost && !hasPlanLimits && (
        <div className="muted" data-testid="usage-subscription-hint">
          Subscription billing: costs are hidden.{' '}
          <button type="button" className="link" onClick={openSettings}>
            Show plan limits
          </button>
        </div>
      )}
      {!model.hasData ? (
        <Empty sources={sources} />
      ) : (
        <>
          {display.showLimits && layout === 'default' && limit && (
            <Limit
              bar={limit}
              now={model.now}
              testId="usage-limit"
              title={model.limits.map((l) => l.label).join('\n')}
            />
          )}
          {display.showSessions && model.sessions.length > 0 && (
            <div className="hide-compact" data-testid="usage-sessions">
              <div className="heading">ACTIVE SESSIONS</div>
              {model.sessions.slice(0, display.maxSessions).map((s) => (
                <Session
                  key={s.sessionId}
                  s={s}
                  now={model.now}
                  onOpen={openSession}
                  showCost={showCost}
                  dense={layout === 'minimal'}
                />
              ))}
            </div>
          )}
          {display.showProject && showCost && model.project && (
            <div className="muted hide-compact" data-testid="usage-project">
              {model.project.name ?? 'This project'}: today {usd(model.project.todayUsd)} · last 7 days{' '}
              {usd(model.project.last7DaysUsd)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
