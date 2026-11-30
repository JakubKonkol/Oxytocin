import { describe, expect, it } from 'vitest';
import { groupTooltip, limitGroups, limitName, percent, splitAccountLabel } from './limits';
import type { LimitBar } from './types';

const now = Date.parse('2026-11-30T10:00:00Z');
const bar = (short: string, ratio: number, resetsIn: number | null): LimitBar => ({
  kind: 'agent-limit',
  label: `${Math.round(ratio * 100)}% of ${short} limit`,
  short,
  ratio,
  resetsAt: resetsIn === null ? null : now + resetsIn,
  window: short,
  observedAt: now - 60_000,
});

describe('sidebar limit groups', () => {
  it('splits an account label and names a budget bar', () => {
    expect(splitAccountLabel('Claude (else-jakub)')).toEqual(['Claude', 'else-jakub']);
    expect(splitAccountLabel('Daily budget')).toEqual(['Daily budget', undefined]);
    expect(limitName('45% of daily budget ($10.00)')).toBe('Daily budget ($10.00)');
    expect(limitName('120% of Claude 5-hour block limit')).toBe('Claude 5-hour block limit');
    expect(percent(0.235)).toBe(24);
    expect(percent(-0.1)).toBe(0);
  });

  it('groups the plan limits per account, then the budget bar when it is shown', () => {
    const budget: LimitBar = {
      kind: 'global-budget',
      label: '45% of daily budget ($10.00)',
      short: 'Day',
      ratio: 0.45,
      resetsAt: null,
    };
    const model = {
      accountLimits: [
        {
          agent: 'claude-code',
          account: 'main',
          label: 'Claude (main)',
          bars: [bar('5h', 0.04, 3_600_000), bar('Week', 0.01, null)],
        },
        { agent: 'codex', account: 'main', label: 'Codex (main)', bars: [bar('5h', 0, null)] },
      ],
      limit: budget,
    };
    const groups = limitGroups(model, true);
    expect(groups.map((g) => [g.kind, g.name, g.detail, g.bars.length])).toEqual([
      ['account', 'Claude', 'main', 2],
      ['account', 'Codex', 'main', 1],
      ['budget', 'Daily budget ($10.00)', undefined, 1],
    ]);
    expect(groups[0]!.observedAt).toBe(now - 60_000);
    expect(limitGroups(model, false)).toHaveLength(2);
    expect(limitGroups({ accountLimits: [], limit: null }, true)).toEqual([]);
  });

  it('puts every limit, its reset and the time of the reading in the tooltip', () => {
    const [group] = limitGroups(
      {
        accountLimits: [
          {
            agent: 'claude-code',
            account: 'w',
            label: 'Claude (Work)',
            bars: [bar('5h', 0.75, 3_600_000), bar('Week', 0.41, null)],
          },
        ],
        limit: null,
      },
      false,
    );
    const lines = groupTooltip(group!, now).split('\n');
    expect(lines[0]).toBe('Claude (Work)');
    expect(lines[1]).toBe('5h: 75% · resets in 1h 0m');
    expect(lines[2]).toBe('Week: 41%');
    expect(lines[3]).toMatch(/^as of /);
  });
});
