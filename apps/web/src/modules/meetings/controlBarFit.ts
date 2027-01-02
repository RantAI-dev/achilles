/** What a zone's buttons need side by side, with the bar's 8 px gap between them. */
export function contentWidth(zone: HTMLElement | null): number {
  if (!zone) return 0;
  const items = Array.from(zone.children) as HTMLElement[];
  return items.reduce((sum, item) => sum + item.offsetWidth, 0) + 8 * Math.max(0, items.length - 1);
}

/**
 * Whether one row holds the bar: the two side zones are equal, so each gets half of what the middle
 * leaves after the 16 px of padding on each end and the two 8 px gaps between zones.
 */
export function barFits(barWidth: number, centerWidth: number, sideWidth: number): boolean {
  return (barWidth - 32 - 16 - centerWidth) / 2 >= sideWidth;
}

/** Below this bar width the row cannot hold even the compact centre, so it wraps (tier 4). */
export const BAR_NARROW_MIN = 480;
/**
 * Extra room the labelled centre needs before the bar chooses it. The labelled width is remembered
 * from when it rendered (it cannot be measured while icon-only), so demanding slack keeps a
 * borderline bar from flipping between tiers on sub-pixel rounding.
 */
export const LABEL_SLACK = 16;
/** The bar's own chrome in a measured row: 16 px padding at each end (px-4) and two 8 px gaps. */
const ROW_CHROME = 48;

/** Whether the measured left, centre and right zones fit one row inside the bar. */
export function rowFits(barWidth: number, leftWidth: number, centerWidth: number, sideWidth: number): boolean {
  return leftWidth + centerWidth + sideWidth + ROW_CHROME <= barWidth;
}

/**
 * The bar's tiers, best first: `labeled` (words beside icons), `icon` (icons only), `more`
 * (everything but mic, camera, More and Leave in the menu), `more-compact` (the same centre
 * with the title zone hidden, so a panel-open desktop bar such as 594 px stays on one row),
 * then `narrow` (wrapped second row). Words go first: `more` is reached only when the
 * icon-only centre cannot fit either.
 */
export type ControlBarTier = 'labeled' | 'icon' | 'more' | 'more-compact' | 'narrow';

export interface ControlBarWidths {
  /** The title zone's width (clock + people), remembered at its widest. */
  left: number;
  /** The centre as rendered with labels; 0 while unmeasured. */
  labeled: number;
  /** The centre as rendered icon-only; 0 while unmeasured. */
  icon: number;
  /** The compact centre (mic, camera, More, Leave); 0 while unmeasured. */
  more: number;
  /** The right zone's current width. */
  side: number;
}

/**
 * The tier for a bar of `barWidth` px measured as `widths`. An unmeasured centre (0) counts as
 * fitting, so the bar renders that tier once, measures it, and only then decides: each unknown
 * width costs one layout pass on mount, never a render loop.
 */
export function controlBarTier(barWidth: number, widths: ControlBarWidths): ControlBarTier {
  if (barWidth < BAR_NARROW_MIN) return 'narrow';
  if (rowFits(barWidth, widths.left, widths.labeled + LABEL_SLACK, widths.side)) return 'labeled';
  if (rowFits(barWidth, widths.left, widths.icon, widths.side)) return 'icon';
  if (rowFits(barWidth, widths.left, widths.more, widths.side)) return 'more';
  if (rowFits(barWidth, 0, widths.more, widths.side)) return 'more-compact';
  return 'narrow';
}
