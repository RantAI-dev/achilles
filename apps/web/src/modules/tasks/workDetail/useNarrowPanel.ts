import { useLayoutEffect, useState, type RefObject } from 'react';

/** Where work details stop fitting two columns: the same 42rem as the grid's `@2xl/detail` step. */
export const TWO_COLUMN_MIN = 672;

/**
 * Whether the details panel is too narrow for two columns, such as the side peek or a phone. A panel
 * that reports no width (not laid out yet) counts as wide, so nothing is hidden behind a tab by mistake.
 */
export function useNarrowPanel(ref: RefObject<HTMLElement | null>, min = TWO_COLUMN_MIN): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const width = el.getBoundingClientRect().width;
      setNarrow(width > 0 && width < min);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, min]);
  return narrow;
}
