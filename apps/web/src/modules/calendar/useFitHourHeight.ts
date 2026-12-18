import { useEffect, useState } from 'react';
import { HOUR_HEIGHT } from './calendarSegments';

/**
 * The hour height that lets the open hours fill the scroller below its sticky header, so a grid
 * with folded off-hours ends at the bottom of the panel instead of leaving a blank strip.
 * Never below HOUR_HEIGHT: a grid taller than the panel keeps scrolling as before.
 */
export function useFitHourHeight(element: HTMLElement | null, openHours: number, foldsPx: number): number {
  const [available, setAvailable] = useState(0);

  useEffect(() => {
    if (!element || typeof ResizeObserver === 'undefined') return;
    const header = element.querySelector<HTMLElement>('[data-sticky-header]');
    // The scroller's bottom padding (room above the floating composer) is not room for hours.
    const measure = () => {
      const padding = parseFloat(getComputedStyle(element).paddingBottom) || 0;
      setAvailable(element.clientHeight - (header?.offsetHeight ?? 0) - padding);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (header) observer.observe(header);
    return () => observer.disconnect();
  }, [element]);

  return fitHourHeight(available, openHours, foldsPx);
}

export function fitHourHeight(available: number, openHours: number, foldsPx: number): number {
  if (openHours <= 0 || available <= 0) return HOUR_HEIGHT;
  // Whole pixels keep the hour lines crisp; the last fraction of a pixel stays blank.
  return Math.max(HOUR_HEIGHT, Math.floor((available - foldsPx) / openHours));
}
