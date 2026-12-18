import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from 'react';
import { HOUR_HEIGHT } from './calendarSegments';

export type GridScrollAxis = 'vertical' | 'horizontal';

/** A focus from a notification: the popover trigger with `key` is scrolled into view. */
export interface FocusRequest {
  key: string;
}

interface UseGridScrollArgs {
  workStartHour: number;
  /**
   * Where a vertical grid opens, when its rows are not all one hour tall (folded off-hours). A ref
   * is read when the opening is applied, so a view can set it from a scale it builds after this hook.
   */
  openAtPx?: number | { readonly current: number };
  axis?: GridScrollAxis;
  /** Remounts of the scroller in the same view restore the saved position instead of opening at working hours. */
  restoreOnRemount?: boolean;
  /** Column width used when the hour cells cannot be measured (no layout). */
  fallbackUnit?: number;
  /** A new request (a focus, not a click) scrolls its trigger into view and keeps the position. */
  focusRequest?: FocusRequest | null;
}

interface UseGridScrollResult {
  scrollRef: (node: HTMLElement | null) => void;
  onScroll: (event: UIEvent<HTMLElement>) => void;
  /** The scroller, once mounted. */
  element: HTMLElement | null;
  /** The user placed the grid (opened or folded a run): later changes leave the position alone. */
  keep: () => void;
  /** Re-applies the opening position while nobody has placed the grid, after the rows change height. */
  reopen: () => void;
}

/**
 * Where the grid's position comes from, which decides what late settings do to it.
 * `opening`: nobody has placed the grid, so a settings change re-applies working hours.
 * `kept`: a focus or the user placed it, so a settings change leaves it where it is.
 */
type Hold = 'opening' | 'kept';

interface Position {
  top: number;
  left: number;
}

const same = (a: number, b: number) => Math.abs(a - b) < 0.5;

/**
 * Opening scroll of a calendar grid: the scroller opens with `workStartHour` at the first
 * visible row (or column, right of the sticky room column). A focus keeps its position and
 * scrolls only a trigger that is not fully visible. The sticky header height is published as a
 * CSS variable so focused slots and cards can set scroll-margin.
 */
export function useGridScroll({
  workStartHour,
  openAtPx,
  axis = 'vertical',
  restoreOnRemount = false,
  fallbackUnit = 92,
  focusRequest = null,
}: UseGridScrollArgs): UseGridScrollResult {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const elementRef = useRef<HTMLElement | null>(null);
  const appliedElementRef = useRef<HTMLElement | null>(null);
  const holdRef = useRef<Hold>('opening');
  // The position the hook last wrote and read back. A scroll event at this position comes from
  // the hook or from the browser clamping its request, not from the user.
  const settledRef = useRef<Position | null>(null);
  const savedRef = useRef<number | null>(null);
  // A request that is already set at mount is stale: a view that remounts on a view switch must not
  // scroll to a focus from before. A focus opens its popover after its view has mounted.
  const handledFocusRef = useRef<FocusRequest | null>(focusRequest);
  const workStartHourRef = useRef(workStartHour);
  workStartHourRef.current = workStartHour;
  const openAtPxRef = useRef(openAtPx);
  openAtPxRef.current = openAtPx;
  const axisRef = useRef(axis);
  axisRef.current = axis;
  const fallbackUnitRef = useRef(fallbackUnit);
  fallbackUnitRef.current = fallbackUnit;

  const positionOf = useCallback(
    (node: HTMLElement) => (axisRef.current === 'vertical' ? node.scrollTop : node.scrollLeft),
    []
  );

  const settle = useCallback(
    (node: HTMLElement) => {
      settledRef.current = { top: node.scrollTop, left: node.scrollLeft };
      savedRef.current = positionOf(node);
    },
    [positionOf]
  );

  const setPosition = useCallback(
    (node: HTMLElement, value: number) => {
      if (axisRef.current === 'vertical') node.scrollTop = value;
      else node.scrollLeft = value;
      settle(node);
    },
    [settle]
  );

  const scrollRef = useCallback(
    (node: HTMLElement | null) => {
      const previous = elementRef.current;
      if (previous && previous !== node) savedRef.current = positionOf(previous);
      elementRef.current = node;
      setElement(node);
    },
    [positionOf]
  );

  const measureUnit = useCallback((node: HTMLElement): number => {
    if (axisRef.current === 'vertical') return HOUR_HEIGHT;
    const cell = node.querySelector<HTMLElement>('[data-grid-hour="0"]');
    const width = cell?.offsetWidth ?? 0;
    return width > 0 ? width : fallbackUnitRef.current;
  }, []);

  const openPosition = useCallback(
    (node: HTMLElement) =>
      axisRef.current === 'vertical' && openAtPxRef.current !== undefined
        ? typeof openAtPxRef.current === 'number'
          ? openAtPxRef.current
          : openAtPxRef.current.current
        : workStartHourRef.current * measureUnit(node),
    [measureUnit]
  );

  // The sticky header grows when an all-day row appears. An untouched grid goes back to working hours,
  // because the browser does not keep the first visible row once the header is taller.
  const headerRef = useRef<{ node: HTMLElement; height: number } | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const header = element.querySelector<HTMLElement>('[data-sticky-header]');
    if (!header || header.offsetHeight <= 0) return;
    element.style.setProperty('--cal-sticky-header-height', `${header.offsetHeight}px`);
    const last = headerRef.current;
    headerRef.current = { node: element, height: header.offsetHeight };
    if (last?.node === element && last.height !== header.offsetHeight && holdRef.current === 'opening') {
      setPosition(element, openPosition(element));
    }
  });

  // Opening: working hours on a mount, and on a settings change while nobody has placed the grid.
  // Opening or folding a run is not a settings change: the view calls keep() first, and openAtPx is
  // read through a ref, so a fold never scrolls the grid back to working hours.
  // A remount restores the saved position when the view asks for it, or when a focus placed it.
  useLayoutEffect(() => {
    if (!element) return;
    const isRemount = appliedElementRef.current !== null && appliedElementRef.current !== element;
    appliedElementRef.current = element;
    if (isRemount && savedRef.current !== null && (restoreOnRemount || holdRef.current === 'kept')) {
      setPosition(element, savedRef.current);
      return;
    }
    if (holdRef.current === 'opening') setPosition(element, openPosition(element));
  }, [element, workStartHour, restoreOnRemount, openPosition, setPosition]);

  // A focus scrolls its trigger the least distance that shows it, and keeps the position.
  const revealFocus = useCallback(
    (node: HTMLElement, key: string) => {
      const target = node.querySelector<HTMLElement>(`[data-popover-key="${escapedAttributeValue(key)}"]`);
      if (!target) return;
      const targetRect = target.getBoundingClientRect();
      const allDayRow = target.closest<HTMLElement>('[data-allday-row]');
      if (allDayRow && node.contains(allDayRow)) {
        // The all-day row sits inside the sticky header: only the row scrolls, never the grid.
        const rowRect = allDayRow.getBoundingClientRect();
        const delta = revealDelta(targetRect.top, targetRect.bottom, rowRect.top, rowRect.bottom);
        if (delta) allDayRow.scrollTop += delta;
        return;
      }
      const box = node.getBoundingClientRect();
      if (axisRef.current === 'vertical') {
        const header = node.querySelector<HTMLElement>('[data-sticky-header]');
        const visibleTop = box.top + (header ? header.getBoundingClientRect().height : 0);
        const dy = revealDelta(targetRect.top, targetRect.bottom, visibleTop, box.bottom);
        const dx = revealDelta(targetRect.left, targetRect.right, box.left, box.right);
        if (dy) node.scrollTop += dy;
        if (dx) node.scrollLeft += dx;
      } else {
        const stickyColumn = node.querySelector<HTMLElement>('[data-sticky-room-col]');
        const visibleLeft = box.left + (stickyColumn ? stickyColumn.getBoundingClientRect().width : 0);
        const dx = revealDelta(targetRect.left, targetRect.right, visibleLeft, box.right);
        if (dx) node.scrollLeft += dx;
      }
      settle(node);
    },
    [settle]
  );

  useLayoutEffect(() => {
    if (!element || !focusRequest || focusRequest === handledFocusRef.current) return;
    handledFocusRef.current = focusRequest;
    holdRef.current = 'kept';
    revealFocus(element, focusRequest.key);
  }, [element, focusRequest, revealFocus]);

  const onScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      const node = event.currentTarget;
      savedRef.current = positionOf(node);
      const settled = settledRef.current;
      if (settled && same(settled.top, node.scrollTop) && same(settled.left, node.scrollLeft)) return;
      holdRef.current = 'kept';
    },
    [positionOf]
  );

  const keep = useCallback(() => {
    holdRef.current = 'kept';
  }, []);

  const reopen = useCallback(() => {
    const node = elementRef.current;
    if (node && holdRef.current === 'opening') setPosition(node, openPosition(node));
  }, [openPosition, setPosition]);

  return { scrollRef, onScroll, element, keep, reopen };
}

/** A value for a double-quoted attribute selector, such as `[data-slot-key="…"]`. */
export function escapedAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * The scroll that brings [start, end] into [visibleStart, visibleEnd]. Zero when it is fully
 * visible. A target taller than the area shows its start; otherwise the nearer edge comes into view.
 */
export function revealDelta(start: number, end: number, visibleStart: number, visibleEnd: number): number {
  if (start >= visibleStart && end <= visibleEnd) return 0;
  if (end - start >= visibleEnd - visibleStart || start < visibleStart) return start - visibleStart;
  return end - visibleEnd;
}
