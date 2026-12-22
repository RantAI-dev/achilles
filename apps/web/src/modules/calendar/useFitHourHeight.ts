import { useEffect, useState } from 'react';
import { HOUR_HEIGHT } from './calendarSegments';

/** Hours shrink as far as this when that fits them all on screen; a 30-minute card keeps one line. */
export const MIN_HOUR_HEIGHT = 52;

/**
 * The hour height that lets the open hours fill the scroller below its sticky header, so a grid
 * with folded off-hours ends at the bottom of the panel instead of leaving a blank strip.
 * A grid that cannot fit even at MIN_HOUR_HEIGHT scrolls anyway, so it keeps HOUR_HEIGHT.
 */
export function useFitHourHeight(element: HTMLElement | null, openHours: number, foldsPx: number): number {
  const [available, setAvailable] = useState(0);

  useEffect(() => {
    if (!element || typeof ResizeObserver === 'undefined') return;
    const header = element.querySelector<HTMLElement>('[data-sticky-header]');
    // The scroller's bottom padding and the spacer that clears the phone tab bar are not room for hours.
    const measure = () => {
      const spacer = parseFloat(getComputedStyle(element, '::after').height) || 0;
      const padding = (parseFloat(getComputedStyle(element).paddingBottom) || 0) + spacer;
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
  // Browsers lay out in 1/64 px, so this leaves no visible strip below the last row.
  const fit = Math.floor(((available - foldsPx) / openHours) * 64) / 64;
  return fit >= MIN_HOUR_HEIGHT ? fit : HOUR_HEIGHT;
}
