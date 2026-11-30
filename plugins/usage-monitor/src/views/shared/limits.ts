import { clock, duration } from './format';
import type { LimitBar, SidebarModel } from './types';

/** One block of limits in the sidebar: an account's plan limits, or the budget / 5-hour block bar. */
export interface LimitGroup {
  key: string;
  /** `account`: plan limits of an agent account; `budget`: the budget or Claude block bar (`model.limit`). */
  kind: 'account' | 'budget';
  agent?: string;
  account?: string;
  /** "Claude", "Daily budget ($10.00)". */
  name: string;
  /** The account's name ("main", "Work"); absent for budgets. */
  detail?: string;
  bars: LimitBar[];
  /** The newest reading of the group's agent limits. */
  observedAt?: number;
}

/** "Claude (Work)" → ["Claude", "Work"]. */
export function splitAccountLabel(label: string): [string, string | undefined] {
  const m = /^(.*?) \((.*)\)$/.exec(label);
  return m ? [m[1]!, m[2]!] : [label, undefined];
}

/** "45% of daily budget ($10.00)" → "Daily budget ($10.00)". */
export function limitName(label: string): string {
  const rest = label.replace(/^\d+% of /, '');
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

export const percent = (ratio: number) => Math.max(0, Math.round(ratio * 100));

/** The plan limits per account, then the budget / Claude block bar the card shows (when there is one). */
export function limitGroups(model: Pick<SidebarModel, 'accountLimits' | 'limit'>, withLimit: boolean): LimitGroup[] {
  const groups: LimitGroup[] = (model.accountLimits ?? []).map((g) => {
    const [name, detail] = splitAccountLabel(g.label);
    const observed = g.bars.map((b) => b.observedAt ?? 0).filter((t) => t > 0);
    return {
      key: `${g.agent}/${g.account}`,
      kind: 'account',
      agent: g.agent,
      account: g.account,
      name,
      detail,
      bars: g.bars,
      observedAt: observed.length > 0 ? Math.max(...observed) : undefined,
    };
  });
  if (withLimit && model.limit)
    groups.push({ key: 'limit', kind: 'budget', name: limitName(model.limit.label), bars: [model.limit] });
  return groups;
}

/** A bar's details for a tooltip: "5h: 24% · resets in 2h 0m". */
export function barTooltip(bar: LimitBar, now: number): string {
  const head =
    bar.kind !== 'agent-limit'
      ? bar.label
      : bar.short
        ? `${bar.short}: ${percent(bar.ratio)}%`
        : `${percent(bar.ratio)}%`;
  return `${head}${bar.resetsAt ? ` · resets in ${duration(bar.resetsAt - now)}` : ''}`;
}

/** A group's details for a tooltip: one line per limit, then the time of the reading. */
export function groupTooltip(group: LimitGroup, now: number): string {
  const title = group.detail ? `${group.name} (${group.detail})` : group.name;
  const lines = group.bars.map((b) => barTooltip(b, now));
  return [title, ...lines, ...(group.observedAt ? [`as of ${clock(group.observedAt)}`] : [])].join('\n');
}
