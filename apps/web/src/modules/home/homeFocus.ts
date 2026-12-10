import type { WidgetId } from './homeLayout';
import type { Box } from './homePlacement';

/** The widget to focus once `id` is gone: the next one in reading order, else the one before it. */
export function neighbourOf(boxes: Box[], id: WidgetId): WidgetId | null {
  const order = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x).map((b) => b.id);
  const i = order.indexOf(id);
  return order[i + 1] ?? order[i - 1] ?? null;
}

/** Puts focus on that widget's grip, or on "Add widget" when no widget is left. */
export function focusAfterRemoval(grid: HTMLElement | null, to: WidgetId | null) {
  const grip = to ? grid?.querySelector<HTMLElement>(`[data-widget="${to}"] [data-grip]`) : null;
  (grip ?? document.querySelector<HTMLElement>('[data-home-add]'))?.focus();
}
