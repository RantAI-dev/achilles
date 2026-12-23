import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { buildHourScale, type FoldEdge } from './hourScale';
import { useFitHourHeight } from './useFitHourHeight';
import { useGridScroll, type FocusRequest } from './useGridScroll';

interface UseHourGridArgs {
  workStartHour: number;
  workEndHour: number;
  foldedOffHours: Record<FoldEdge, boolean>;
  focusRequest: FocusRequest | null | undefined;
  onToggleFold: (edge: FoldEdge) => void;
}

/**
 * The scroller and hour scale of a Day or Week grid. The grid opens at the work start (or at the
 * top when the early hours are folded), the open hours stretch to fill the panel, and opening or
 * folding a run keeps the scroll position instead of jumping back to the work start.
 */
export function useHourGrid({ workStartHour, workEndHour, foldedOffHours, focusRequest, onToggleFold }: UseHourGridArgs) {
  const baseScale = useMemo(
    () => buildHourScale(workStartHour, workEndHour, foldedOffHours),
    [workStartHour, workEndHour, foldedOffHours]
  );
  // Read when the opening is applied, so it follows the stretched scale built below.
  const openAt = useRef(0);
  const gridScroll = useGridScroll({ workStartHour, openAtPx: openAt, focusRequest: focusRequest ?? null });
  const hourPx = useFitHourHeight(
    gridScroll.element,
    baseScale.visibleHours.length,
    baseScale.totalPx - baseScale.visibleHours.length * baseScale.hourPx
  );
  const scale = useMemo(
    () => (hourPx === baseScale.hourPx ? baseScale : buildHourScale(workStartHour, workEndHour, foldedOffHours, hourPx)),
    [baseScale, hourPx, workStartHour, workEndHour, foldedOffHours]
  );
  openAt.current = scale.early ? 0 : scale.y(workStartHour);

  const { reopen, keep } = gridScroll;
  // Stretched hours move the work start: an untouched grid opens there again.
  useLayoutEffect(() => {
    reopen();
  }, [scale.hourPx, reopen]);

  const toggleFold = useCallback(
    (edge: FoldEdge) => {
      keep();
      onToggleFold(edge);
    },
    [keep, onToggleFold]
  );

  return { gridScroll, scale, toggleFold };
}
