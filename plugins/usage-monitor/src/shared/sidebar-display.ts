/** How the sidebar card lays out the limits (setting `usage.sidebar.layout`). */
export const SIDEBAR_LAYOUTS = ['default', 'minimal', 'modern', 'rings'] as const;
export type SidebarLayout = (typeof SIDEBAR_LAYOUTS)[number];

export const SIDEBAR_LAYOUT_NAMES: Record<SidebarLayout, string> = {
  default: 'Default',
  minimal: 'Minimal',
  modern: 'Modern',
  rings: 'Rings',
};

/** What the sidebar card shows (settings `usage.sidebar.*`). */
export interface SidebarDisplay {
  layout: SidebarLayout;
  showToday: boolean;
  showBurnRate: boolean;
  showLimits: boolean;
  showSessions: boolean;
  maxSessions: number;
  showProject: boolean;
}

export const DEFAULT_SIDEBAR_DISPLAY: SidebarDisplay = {
  layout: 'default',
  showToday: true,
  showBurnRate: true,
  showLimits: true,
  showSessions: true,
  maxSessions: 4,
  showProject: true,
};
