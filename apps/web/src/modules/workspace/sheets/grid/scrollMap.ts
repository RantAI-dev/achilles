/**
 * A browser cannot lay out an element as tall as the largest sheet, so the spacer stops at a cap
 * and above it the scroll position is stretched over the content.
 */
export const SCROLL_CAP = 8_000_000;

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);

export const spacerLength = (content: number, visible: number): number =>
  Math.min(content, Math.max(SCROLL_CAP, visible));

function ranges(content: number, visible: number) {
  return { scroll: Math.max(0, spacerLength(content, visible) - visible), offset: Math.max(0, content - visible) };
}

/** The content offset shown at a scroll position. */
export function offsetFor(scroll: number, content: number, visible: number): number {
  const range = ranges(content, visible);
  if (range.scroll === 0) return 0;
  return range.scroll === range.offset
    ? clamp(scroll, range.offset)
    : (clamp(scroll, range.scroll) / range.scroll) * range.offset;
}

export function scrollFor(offset: number, content: number, visible: number): number {
  const range = ranges(content, visible);
  if (range.offset === 0) return 0;
  return range.scroll === range.offset
    ? clamp(offset, range.offset)
    : (clamp(offset, range.offset) / range.offset) * range.scroll;
}
