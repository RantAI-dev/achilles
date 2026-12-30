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
