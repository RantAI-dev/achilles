/** Lays the textarea on its cell, inside the view even when the cell is not. */
import { fontOf, type Measure } from './paintText';
import { shownColor } from './readable';
import { mergeAt } from './selection';
import type { GridTheme } from './theme';
import type { SheetGridProps } from './types';
import { areaRect, startOf, type View } from './viewport';

/** Below this iOS zooms into a focused field. */
const TOUCH_FONT = 16;

export function placeEditor(
  element: HTMLTextAreaElement,
  props: SheetGridProps,
  view: View,
  theme: GridTheme,
  measure: Measure,
  touch: boolean,
): void {
  const { edit, selection, source } = props;
  const target = edit?.at ?? selection.active;
  const area = mergeAt(source.merges, target.row, target.col) ?? {
    top: target.row,
    bottom: target.row,
    left: target.col,
    right: target.col,
  };
  const x = startOf(view, 'col', area.left);
  const y = startOf(view, 'row', area.top);
  let width = view.cols.offsetOf(area.right + 1) - view.cols.offsetOf(area.left);
  let height = view.rows.offsetOf(area.bottom + 1) - view.rows.offsetOf(area.top);
  const style = source.cell(area.top, area.left)?.style ?? null;
  const own = fontOf(style, theme.font);
  const px = touch ? Math.max(TOUCH_FONT, own.px) : own.px;
  const font = own.font.replace(`${own.px}px`, `${px}px`);
  if (edit) {
    const lines = element.value.split('\n').map((line) => measure(font, line));
    width = Math.max(width, Math.max(...lines) + 12);
    width = Math.min(width, view.width - Math.max(x, view.headerWidth));
    const rows = lines.reduce((count, line) => count + Math.max(1, Math.ceil(line / Math.max(1, width - 8))), 0);
    height = Math.max(height, rows * px * 1.25 + 4);
    // The browser wraps at words and knows better. It is asked at the cell's width and least height.
    Object.assign(element.style, { font, lineHeight: '1.25', width: `${width}px`, height: '0px' });
    height = Math.max(height, element.scrollHeight);
    height = Math.min(height, view.height - Math.max(y, view.headerHeight));
  }
  width = Math.max(1, Math.min(width, view.width - view.headerWidth));
  height = Math.max(1, Math.min(height, view.height - view.headerHeight));
  const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));
  const visible = !!edit && !!areaRect(view, area);
  Object.assign(element.style, {
    left: `${clamp(x, view.headerWidth, view.width - width)}px`,
    top: `${clamp(y, view.headerHeight, view.height - height)}px`,
    width: `${width}px`,
    height: `${height}px`,
    font,
    lineHeight: '1.25',
    opacity: visible ? '1' : '0',
    pointerEvents: visible ? 'auto' : 'none',
    color: shownColor(style?.color, style?.fill, theme),
    backgroundColor: style?.fill ?? theme.background,
  });
}
