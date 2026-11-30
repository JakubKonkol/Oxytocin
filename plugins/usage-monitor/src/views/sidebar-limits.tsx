import './sidebar-limits.css';
import type { SidebarLayout } from '../shared/sidebar-display';
import { clock, duration, level } from './shared/format';
import { barTooltip, groupTooltip, type LimitGroup, percent } from './shared/limits';
import type { LimitBar } from './shared/types';

/** Test ids shared with the default layout: an account's block and its bars, the budget bar. */
const groupTestId = (g: LimitGroup) => (g.kind === 'account' ? 'usage-account-limits' : 'usage-limit');
const barTestId = (g: LimitGroup) => (g.kind === 'account' ? 'usage-subscription-limit' : 'usage-limit-bar');

const fill = (bar: LimitBar) => `${Math.min(100, percent(bar.ratio))}%`;
const resetsIn = (bar: LimitBar, now: number) => (bar.resetsAt ? duration(bar.resetsAt - now) : '');

function GroupName({ group, className }: { group: LimitGroup; className: string }) {
  return (
    <span className={className}>
      <span className="name">{group.name}</span>
      {group.detail && <span className="detail">{group.detail}</span>}
    </span>
  );
}

/** Minimal: a line per account; each limit is its window and percentage over a hairline meter. */
function Minimal({ groups, now }: { groups: LimitGroup[]; now: number }) {
  // Every line gets as many cells as the longest one, so the windows line up in columns.
  const columns = Math.max(...groups.map((g) => g.bars.length));
  return (
    <div className="limits-minimal">
      {groups.map((g) => (
        <div
          key={g.key}
          className="lm-row"
          data-testid={groupTestId(g)}
          data-agent={g.agent}
          data-account={g.account}
          title={groupTooltip(g, now)}
        >
          <GroupName group={g} className="lm-name" />
          <span className="lm-values">
            {g.bars.map((b, i) => (
              <span key={b.window ?? i} className="lm-value" data-level={level(b.ratio)} data-testid={barTestId(g)}>
                <span className="lm-text">
                  {b.short && <span className="lm-win">{b.short}</span>}
                  <span className="lm-pct mono">{percent(b.ratio)}%</span>
                </span>
                <span className="lm-meter" aria-hidden>
                  <span style={{ width: fill(b) }} />
                </span>
              </span>
            ))}
            {Array.from({ length: columns - g.bars.length }, (_, i) => (
              <span key={`pad${i}`} className="lm-value" aria-hidden />
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}

function ResetIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 3v5h5" />
    </svg>
  );
}

/** Modern: a card per account; a row per limit with its window, bar, percentage and the time to its reset. */
function Modern({ groups, now }: { groups: LimitGroup[]; now: number }) {
  return (
    <div className="limits-modern">
      {groups.map((g) => (
        <section
          key={g.key}
          className="lmo-card"
          data-testid={groupTestId(g)}
          data-agent={g.agent}
          data-account={g.account}
        >
          <header className="lmo-head" title={groupTooltip(g, now)}>
            <GroupName group={g} className="lmo-name" />
            {g.observedAt && <span className="lmo-asof">as of {clock(g.observedAt)}</span>}
          </header>
          {g.bars.map((b, i) => (
            <div key={b.window ?? i} className="lmo-row" data-testid={barTestId(g)} title={barTooltip(b, now)}>
              <span className="lmo-win">{b.short ?? 'Limit'}</span>
              <div className="bar" data-level={level(b.ratio)}>
                <span style={{ width: fill(b) }} />
              </div>
              <span className="lmo-pct mono" data-level={level(b.ratio)}>
                {percent(b.ratio)}%
              </span>
              <span className="lmo-reset">
                {b.resetsAt ? (
                  <>
                    <ResetIcon />
                    {resetsIn(b, now)}
                  </>
                ) : null}
              </span>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

function Ring({ bar }: { bar: LimitBar }) {
  return (
    <span className="lr-ring" data-level={level(bar.ratio)}>
      <svg viewBox="0 0 44 44" aria-hidden>
        <circle className="track" cx="22" cy="22" r="18" pathLength={100} />
        <circle
          className="value"
          cx="22"
          cy="22"
          r="18"
          pathLength={100}
          strokeDasharray={`${Math.min(100, percent(bar.ratio))} 100`}
        />
      </svg>
      <span className="lr-pct mono">{percent(bar.ratio)}%</span>
    </span>
  );
}

/** Rings: a tile per account with a gauge per limit, its window and the time to its reset under it. */
function Rings({ groups, now }: { groups: LimitGroup[]; now: number }) {
  return (
    <div className="limits-rings">
      {groups.map((g) => (
        <section
          key={g.key}
          className="lr-tile"
          data-testid={groupTestId(g)}
          data-agent={g.agent}
          data-account={g.account}
          title={groupTooltip(g, now)}
        >
          <GroupName group={g} className="lr-name" />
          <div className="lr-gauges">
            {g.bars.map((b, i) => (
              <div key={b.window ?? i} className="lr-gauge" data-testid={barTestId(g)}>
                <Ring bar={b} />
                <span className="lr-win">{b.short ?? 'Limit'}</span>
                <span className="lr-reset">{resetsIn(b, now) || ' '}</span>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** The limits in one of the alternative layouts (the default layout is drawn by the card itself). */
export function LimitLayout({
  layout,
  groups,
  now,
}: {
  layout: Exclude<SidebarLayout, 'default'>;
  groups: LimitGroup[];
  now: number;
}) {
  if (groups.length === 0) return null;
  return (
    <div className="limits" data-testid="usage-limits" data-layout={layout}>
      {layout === 'minimal' ? (
        <Minimal groups={groups} now={now} />
      ) : layout === 'modern' ? (
        <Modern groups={groups} now={now} />
      ) : (
        <Rings groups={groups} now={now} />
      )}
    </div>
  );
}
