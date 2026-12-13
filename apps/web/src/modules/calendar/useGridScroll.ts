import { useCallback, useLayoutEffect, useRef, useState, type RefObject, type UIEvent } from 'react';
import { HOUR_HEIGHT } from './calendarSegments';

export type GridScrollAxis = 'vertical' | 'horizontal';

interface UseGridScrollArgs {
  workStartHour: number;
  axis?: GridScrollAxis;
  /** Remounts of the scroller in the same view restore the saved position instead of opening at working hours. */
  restoreOnRemount?: boolean;
  /** Column width used when the hour cells cannot be measured (no layout). */
  fallbackUnit?: number;
}

interface UseGridScrollResult {
  scrollRef: (node: HTMLElement | null) => void;
  onScroll: (event: UIEvent<HTMLElement>) => void;
  scrollerRef: RefObject<HTMLElement | null>;
}

/**
 * Opening scroll of a calendar grid: the scroller opens with `workStartHour` at the first
 * visible row (or column, right of the sticky room column). Late settings re-apply the
 * opening only while the user has not scrolled; data, date, zone and minute changes keep
 * the position because only a mount or a settings change re-applies it. The sticky header
 * height is published as a CSS variable so focused slots and cards can set scroll-margin.
 */
export function useGridScroll({
  workStartHour,
  axis = 'vertical',
  restoreOnRemount = false,
  fallbackUnit = 92,
}: UseGridScrollArgs): UseGridScrollResult {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const elementRef = useRef<HTMLElement | null>(null);
  const appliedElementRef = useRef<HTMLElement | null>(null);
  const appliedRef = useRef(false);
  const userScrolledRef = useRef(false);
  const programmaticRef = useRef<number | null>(null);
  const savedRef = useRef<number | null>(null);
  const workStartHourRef = useRef(workStartHour);
  workStartHourRef.current = workStartHour;
  const axisRef = useRef(axis);
  axisRef.current = axis;
  const fallbackUnitRef = useRef(fallbackUnit);
  fallbackUnitRef.current = fallbackUnit;

  const positionOf = useCallback(
    (node: HTMLElement) => (axisRef.current === 'vertical' ? node.scrollTop : node.scrollLeft),
    []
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

  const applyScroll = useCallback((node: HTMLElement, value: number) => {
    programmaticRef.current = value;
    if (axisRef.current === 'vertical') node.scrollTop = value;
    else node.scrollLeft = value;
    savedRef.current = value;
  }, []);

  useLayoutEffect(() => {
    if (!element) return;
    const header = element.querySelector<HTMLElement>('[data-sticky-header]');
    if (header && header.offsetHeight > 0) {
      element.style.setProperty('--cal-sticky-header-height', `${header.offsetHeight}px`);
    }
  });

  useLayoutEffect(() => {
    if (!element) return;
    const target = workStartHourRef.current * measureUnit(element);
    if (appliedElementRef.current !== element) {
      const isRemount = appliedElementRef.current !== null;
      appliedElementRef.current = element;
      if (isRemount && restoreOnRemount && savedRef.current !== null) {
        applyScroll(element, savedRef.current);
        appliedRef.current = true;
        return;
      }
      if (!appliedRef.current) {
        appliedRef.current = true;
        applyScroll(element, target);
        return;
      }
    }
    if (!appliedRef.current) {
      appliedRef.current = true;
      applyScroll(element, target);
      return;
    }
    if (!userScrolledRef.current) applyScroll(element, target);
  }, [element, workStartHour, restoreOnRemount, measureUnit, applyScroll]);

  const onScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      const position = positionOf(event.currentTarget);
      savedRef.current = position;
      if (programmaticRef.current !== null && Math.abs(position - programmaticRef.current) < 0.5) {
        programmaticRef.current = null;
        return;
      }
      userScrolledRef.current = true;
    },
    [positionOf]
  );

  return { scrollRef, onScroll, scrollerRef: elementRef };
}

function escapedAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Scrolls `container` the least distance that makes `target` visible below the sticky
 * header (or right of the sticky room column). Returns false when it is already visible,
 * so a click on a visible card never moves the grid.
 */
export function scrollElementIntoGridView(
  container: HTMLElement,
  target: HTMLElement,
  axis: GridScrollAxis = 'vertical'
): boolean {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (axis === 'vertical') {
    const header = container.querySelector<HTMLElement>('[data-sticky-header]');
    const visibleTop = containerRect.top + (header ? header.getBoundingClientRect().height : 0);
    const visibleBottom = containerRect.bottom;
    const verticallyVisible = targetRect.bottom > visibleTop && targetRect.top < visibleBottom;
    const horizontallyVisible = targetRect.right > containerRect.left && targetRect.left < containerRect.right;
    if (verticallyVisible && horizontallyVisible) return false;
    if (!verticallyVisible) {
      container.scrollTop +=
        targetRect.top < visibleTop ? targetRect.top - visibleTop : targetRect.bottom - visibleBottom;
    }
    if (!horizontallyVisible) {
      container.scrollLeft +=
        targetRect.left < containerRect.left
          ? targetRect.left - containerRect.left
          : targetRect.right - containerRect.right;
    }
    return true;
  }
  const stickyColumn = container.querySelector<HTMLElement>('[data-sticky-room-col]');
  const visibleLeft = containerRect.left + (stickyColumn ? stickyColumn.getBoundingClientRect().width : 0);
  const visibleRight = containerRect.right;
  if (targetRect.right > visibleLeft && targetRect.left < visibleRight) return false;
  container.scrollLeft +=
    targetRect.left < visibleLeft ? targetRect.left - visibleLeft : targetRect.right - visibleRight;
  return true;
}

/** Scrolls the popover trigger with `key` into the grid view when it is off-screen. */
export function scrollPopoverTriggerIntoView(
  container: HTMLElement | null,
  key: string | null,
  axis: GridScrollAxis = 'vertical'
): boolean {
  if (!container || !key) return false;
  const target = container.querySelector<HTMLElement>(`[data-popover-key="${escapedAttributeValue(key)}"]`);
  if (!target) return false;
  return scrollElementIntoGridView(container, target, axis);
}
