import type { AgentRef } from '../engine';
import type { Billing } from '../settings';
import type { Database } from '../store/db';
import { activeBlock, BLOCK_MS } from './blocks';
import { type BudgetStatus, evaluateBudget, listBudgets } from './budgets';
import { addDays, periodRange, startOfDay, type WeekStart } from './periods';
import { breakdown, burnRate, summary, type TokenTotals } from './queries';

export const LIVE_WINDOW_MS = 10 * 60 * 1000;
const RECENT_ACTIVITY_MS = 30 * 1000;

export interface LiveSession {
  sessionId: string;
  agent: string;
  model: string | null;
  projectId: string | null;
  projectName: string | undefined;
  terminalId: string | null;
  /** Agent state from the core (working / waiting / idle …) when it runs in an Oxytocin terminal. */
  state: string | null;
  costUsd: number;
  unknownCost: boolean;
  tokens: number;
  startedAt: number;
  lastEventAt: number;
  approximate: boolean;
}

export interface LimitBar {
  kind: 'agent-limit' | 'project-budget' | 'global-budget' | 'claude-block' | 'budget';
  label: string;
  /** The window or period in a word ("5h", "Week", "Day") for the sidebar's compact layouts. */
  short?: string;
  ratio: number;
  resetsAt: number | null;
  exhaustedAt?: number | null;
  /** Agent limits only: the agent's window id (`five_hour`, `seven_day`, `primary` …) and when it was reported. */
  window?: string;
  observedAt?: number;
}

export interface AccountLimitGroup {
  agent: string;
  account: string;
  /** "Claude (main)", "Codex (Work)". */
  label: string;
  bars: LimitBar[];
}

export interface SidebarModel {
  now: number;
  hasData: boolean;
  today: { costUsd: number; tokens: number; unknownCost: boolean; approximate: boolean };
  burnRate: { usdPerHour: number; trend: 'up' | 'down' | 'flat' };
  limit: LimitBar | null;
  limits: LimitBar[];
  /** Claude subscription limits (5-hour, weekly) of the main account with subscription billing (status bar). */
  subscriptionLimits: LimitBar[];
  /** Plan limits per account: "Claude (main)", "Claude (Work)", "Codex (main)"… each with its windows. */
  accountLimits: AccountLimitGroup[];
  sessions: LiveSession[];
  project: { id: string; name: string | undefined; todayUsd: number; last7DaysUsd: number } | null;
  /**
   * Every agent in use is billed by subscription: API-equivalent costs mean nothing to the user, so the sidebar
   * hides them (today's cost and tokens, burn rate, session and project costs).
   */
  subscriptionOnly: boolean;
}

export interface StatusModel {
  todayUsd: number;
  weekUsd: number;
  monthUsd: number;
  /** Top projects of the day by cost (tooltip). */
  topProjects: { name: string; usd: number }[];
  approximate: boolean;
  activeSession: { costUsd: number; agent: string } | null;
  /** New events of a live session within the last 30 s (spinner). */
  busy: boolean;
  /** Claude subscription limits (subscription billing only); replace the cost in the status bar. */
  subscriptionLimits: { window: string; percent: number; resetsAt: number | null }[];
  /** Every agent in use is billed by subscription: tokens replace the API-equivalent cost. */
  subscriptionOnly: boolean;
  tokens: { today: number; week: number; month: number };
}

export interface ViewContext {
  now: number;
  activeProjectId: string | null;
  agents: AgentRef[];
  /** Agent accounts (the main ones and those added in Settings → AI Agents) for the labels of their limits. */
  accounts?: { agent: string; id: string; name: string }[];
  billing: Record<string, Billing>;
  weekStartsOn: WeekStart;
  claudeBlockLimit: { metric: 'tokens' | 'usd'; amount: number } | null;
  projectName: (id: string | null | undefined) => string | undefined;
}

const tokenSum = (t: TokenTotals) => t.total;

/** Agents are "in use" when they have events in this window (or a live session). */
const IN_USE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether every agent in use (events today or in the last 7 days, or a live session) is billed by subscription.
 * Without any recent usage the Claude Code billing decides, since it is the agent most people use.
 */
export function isSubscriptionOnly(db: Database, ctx: ViewContext, live: LiveSession[]): boolean {
  const agents = new Set(live.map((s) => s.agent));
  for (const r of db
    .prepare('SELECT DISTINCT agent FROM sessions WHERE last_event_at >= ?')
    .all(ctx.now - IN_USE_WINDOW_MS) as { agent: string }[])
    agents.add(r.agent);
  if (agents.size === 0) return ctx.billing['claude-code'] === 'subscription';
  return [...agents].every((a) => ctx.billing[a] === 'subscription');
}

/** Sessions with events in the last 10 minutes or with a running agent (§12). */
export function liveSessions(db: Database, ctx: ViewContext): LiveSession[] {
  const running = new Map(ctx.agents.filter((a) => a.sessionId).map((a) => [a.sessionId!, a]));
  const byTerminal = new Map(ctx.agents.map((a) => [a.terminalId, a]));
  const ids = [...running.keys()];
  const rows = db
    .prepare(
      `SELECT s.session_id AS sessionId, s.agent, s.last_model AS model, s.project_id AS projectId,
              s.terminal_id AS terminalId, s.first_event_at AS startedAt, s.last_event_at AS lastEventAt,
              coalesce(sum(e.cost_usd), 0) AS cost,
              coalesce(sum(CASE WHEN e.cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unknown,
              coalesce(sum(e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_write_5m_tokens
                + e.cache_write_1h_tokens), 0) AS tokens
         FROM sessions s JOIN usage_events e ON e.session_id = s.session_id
        WHERE s.last_event_at >= ? ${ids.length > 0 ? `OR s.session_id IN (${ids.map(() => '?').join(',')})` : ''}
        GROUP BY s.session_id ORDER BY s.last_event_at DESC LIMIT 20`,
    )
    .all(ctx.now - LIVE_WINDOW_MS, ...ids) as unknown as {
    sessionId: string;
    agent: string;
    model: string | null;
    projectId: string | null;
    terminalId: string | null;
    startedAt: number;
    lastEventAt: number;
    cost: number;
    unknown: number;
    tokens: number;
  }[];
  return rows.map((r) => {
    const agent = running.get(r.sessionId) ?? (r.terminalId ? byTerminal.get(r.terminalId) : undefined);
    return {
      sessionId: r.sessionId,
      agent: r.agent,
      model: r.model,
      projectId: r.projectId,
      projectName: ctx.projectName(r.projectId),
      terminalId: r.terminalId ?? agent?.terminalId ?? null,
      state: agent?.state ?? null,
      costUsd: r.cost,
      unknownCost: r.unknown > 0,
      tokens: r.tokens,
      startedAt: r.startedAt,
      lastEventAt: r.lastEventAt,
      approximate: ctx.billing[r.agent] === 'subscription',
    };
  });
}

const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;
const money = (usd: number) => `$${usd.toFixed(2)}`;
const PERIOD_LABEL: Record<string, string> = { day: 'daily', week: 'weekly', month: 'monthly', block5h: '5-hour' };
const PERIOD_SHORT: Record<string, string> = { day: 'Day', week: 'Week', month: 'Month', block5h: '5h' };

const AGENT_LABELS: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude' };

function windowLabel(minutes: number | null, window: string): string {
  if (window === 'spend_limit') return 'spend ';
  if (!minutes) return '';
  if (minutes === 10080) return 'weekly ';
  if (minutes % 60 === 0) return `${minutes / 60}h `;
  return `${minutes}-minute `;
}

/** The window in a word: "5h", "Week", "Spend", "30m" ("Limit" when the agent did not say). */
export function windowShort(minutes: number | null, window: string): string {
  if (window === 'spend_limit') return 'Spend';
  if (!minutes) return 'Limit';
  if (minutes === 10080) return 'Week';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function budgetBar(s: BudgetStatus, kind: LimitBar['kind'], projectName: string | undefined): LimitBar {
  const amount =
    s.budget.metric === 'usd'
      ? money(s.budget.amount)
      : `${Math.round(s.budget.amount).toLocaleString('en-US')} tokens`;
  const scope =
    s.budget.scope === 'project'
      ? `${projectName ?? 'project'} `
      : s.budget.scope === 'agent'
        ? `${s.budget.scopeRef} `
        : '';
  return {
    kind,
    label: `${pct(s.ratio)} of ${scope}${PERIOD_LABEL[s.budget.period]} budget (${amount})`,
    short: PERIOD_SHORT[s.budget.period],
    ratio: s.ratio,
    resetsAt: s.range.to > s.range.from ? s.range.to : null,
    exhaustedAt: s.exhaustedAt,
  };
}

/**
 * All limits and the one the sidebar bar shows (§13): a real agent limit with an active session > budget of the
 * active project > global daily budget > the Claude 5-hour block (with an own limit); the most strained one of
 * the first non-empty group. Other budgets appear in the tooltip only.
 */
export function limitBars(
  db: Database,
  ctx: ViewContext,
  _live: LiveSession[],
): { limit: LimitBar | null; limits: LimitBar[]; subscription: LimitBar[]; accounts: AccountLimitGroup[] } {
  const subscription: LimitBar[] = [];
  const groups: LimitBar[][] = [[], [], [], [], []];
  const limits = db
    .prepare(
      `SELECT agent, account, window, used_percent AS used, window_minutes AS minutes, resets_at AS resetsAt,
              observed_at AS observedAt
         FROM agent_limits ORDER BY agent, account, coalesce(window_minutes, 1e9)`,
    )
    .all() as unknown as {
    agent: string;
    account: string;
    window: string;
    used: number | null;
    minutes: number | null;
    resetsAt: number | null;
    observedAt: number;
  }[];
  const byAccount = new Map<string, AccountLimitGroup>();
  for (const l of limits) {
    if (l.used === null) continue;
    const name =
      l.account === 'main' ? 'main' : ctx.accounts?.find((a) => a.agent === l.agent && a.id === l.account)?.name;
    // A removed account.
    if (name === undefined) continue;
    // A window that started over since the reading is at 0 until the agent reports it again.
    const over = l.resetsAt !== null && l.resetsAt < ctx.now;
    const used = over ? 0 : l.used;
    const bar: LimitBar = {
      kind: 'agent-limit',
      label: `${Math.round(used)}% of ${windowLabel(l.minutes, l.window)}limit`,
      short: windowShort(l.minutes, l.window),
      ratio: used / 100,
      resetsAt: over ? null : l.resetsAt,
      window: l.window,
      observedAt: l.observedAt,
    };
    const key = `${l.agent}/${l.account}`;
    const group = byAccount.get(key) ?? {
      agent: l.agent,
      account: l.account,
      label: `${AGENT_LABELS[l.agent] ?? l.agent} (${name})`,
      bars: [],
    };
    group.bars.push(bar);
    byAccount.set(key, group);
    if (!over && l.agent === 'claude-code' && l.account === 'main' && ctx.billing['claude-code'] === 'subscription')
      subscription.push({ ...bar, label: `Claude: ${bar.label}` });
  }
  const agentOrder = (agent: string) => (agent === 'claude-code' ? 0 : agent === 'codex' ? 1 : 2);
  const accounts = [...byAccount.values()].sort(
    (a, b) =>
      agentOrder(a.agent) - agentOrder(b.agent) ||
      Number(b.account === 'main') - Number(a.account === 'main') ||
      a.label.localeCompare(b.label),
  );
  for (const b of listBudgets(db).filter((x) => x.enabled)) {
    const status = evaluateBudget(db, b, ctx.now, ctx.weekStartsOn);
    if (b.scope === 'project' && b.scopeRef === ctx.activeProjectId)
      groups[1]!.push(budgetBar(status, 'project-budget', ctx.projectName(b.scopeRef)));
    else if (b.scope === 'global' && b.period === 'day') groups[2]!.push(budgetBar(status, 'global-budget', undefined));
    else groups[4]!.push(budgetBar(status, 'budget', ctx.projectName(b.scopeRef)));
  }
  if (ctx.claudeBlockLimit && ctx.claudeBlockLimit.amount > 0) {
    const events = db
      .prepare(
        `SELECT ts, coalesce(cost_usd, 0) AS costUsd,
                input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens AS tokens
           FROM usage_events WHERE agent = 'claude-code' AND ts >= ?`,
      )
      .all(ctx.now - 2 * BLOCK_MS) as unknown as { ts: number; costUsd: number; tokens: number }[];
    const block = activeBlock(events, ctx.now);
    if (block) {
      const used = ctx.claudeBlockLimit.metric === 'usd' ? block.costUsd : block.tokens;
      const ratio = used / ctx.claudeBlockLimit.amount;
      groups[3]!.push({
        kind: 'claude-block',
        label: `${pct(ratio)} of Claude 5-hour block limit`,
        short: '5h',
        ratio,
        resetsAt: block.end,
      });
    }
  }
  const all = groups.flat();
  const first = groups.find((g) => g.length > 0);
  const limit = first ? first.reduce((a, b) => (b.ratio > a.ratio ? b : a)) : null;
  return { limit, limits: all, subscription, accounts };
}

export function sidebarModel(db: Database, ctx: ViewContext): SidebarModel {
  const todayFrom = startOfDay(ctx.now);
  const today = summary(db, { from: todayFrom, to: addDays(todayFrom, 1) });
  const agentsToday = (
    db.prepare('SELECT DISTINCT agent FROM usage_events WHERE ts >= ?').all(todayFrom) as { agent: string }[]
  ).map((r) => r.agent);
  const rate = burnRate(db, ctx.now);
  const previous = summary(db, { from: ctx.now - 2 * 60 * 60_000, to: ctx.now - 60 * 60_000 }).costUsd;
  const sessions = liveSessions(db, ctx);
  const { limit, limits, subscription, accounts } = limitBars(db, ctx, sessions);
  let project: SidebarModel['project'] = null;
  if (ctx.activeProjectId) {
    const filter = { projectId: ctx.activeProjectId };
    project = {
      id: ctx.activeProjectId,
      name: ctx.projectName(ctx.activeProjectId),
      todayUsd: summary(db, { from: todayFrom, to: addDays(todayFrom, 1) }, filter).costUsd,
      last7DaysUsd: summary(db, { from: addDays(todayFrom, -6), to: addDays(todayFrom, 1) }, filter).costUsd,
    };
  }
  const hasData =
    (db.prepare('SELECT 1 AS x FROM usage_events LIMIT 1').get() as { x: number } | undefined) !== undefined;
  return {
    now: ctx.now,
    hasData,
    today: {
      costUsd: today.costUsd,
      tokens: tokenSum(today.tokens),
      unknownCost: today.unknownCostEvents > 0,
      approximate: agentsToday.some((a) => ctx.billing[a] === 'subscription'),
    },
    burnRate: {
      usdPerHour: rate.usdPerHour,
      trend: rate.usdPerHour > previous * 1.1 ? 'up' : rate.usdPerHour < previous * 0.9 ? 'down' : 'flat',
    },
    limit,
    limits,
    subscriptionLimits: subscription,
    accountLimits: accounts,
    sessions,
    project,
    subscriptionOnly: isSubscriptionOnly(db, ctx, sessions),
  };
}

export function statusModel(db: Database, ctx: ViewContext): StatusModel {
  const todayFrom = startOfDay(ctx.now);
  const today = summary(db, { from: todayFrom, to: addDays(todayFrom, 1) });
  const live = liveSessions(db, ctx);
  const active = live[0];
  const week = periodRange('week', ctx.now, ctx.weekStartsOn);
  const month = periodRange('month', ctx.now);
  const weekTotals = summary(db, week);
  const monthTotals = summary(db, month);
  return {
    todayUsd: today.costUsd,
    weekUsd: weekTotals.costUsd,
    monthUsd: monthTotals.costUsd,
    topProjects: breakdown(db, { from: todayFrom, to: addDays(todayFrom, 1) }, 'project')
      .filter((p) => p.key && p.costUsd > 0)
      .slice(0, 3)
      .map((p) => ({ name: ctx.projectName(p.key) ?? 'Other', usd: p.costUsd })),
    approximate: live.some((s) => s.approximate),
    activeSession: active ? { costUsd: active.costUsd, agent: active.agent } : null,
    busy: live.some((s) => ctx.now - s.lastEventAt <= RECENT_ACTIVITY_MS),
    subscriptionLimits: limitBars(db, ctx, live).subscription.map((b) => ({
      window: b.window!,
      percent: Math.round(b.ratio * 100),
      resetsAt: b.resetsAt,
    })),
    subscriptionOnly: isSubscriptionOnly(db, ctx, live),
    tokens: { today: tokenSum(today.tokens), week: tokenSum(weekTotals.tokens), month: tokenSum(monthTotals.tokens) },
  };
}
