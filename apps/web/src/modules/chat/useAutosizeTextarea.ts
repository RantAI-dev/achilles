import { useEffect, useLayoutEffect, type RefObject } from 'react';

const MAX_HEIGHT_PX = 200;

/** Grows a controlled textarea with its text up to 200 px; past that the textarea scrolls. */
export function useAutosizeTextarea(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => fit(ref.current), [ref, value]);

  // A side panel opening or a phone turning wraps the same text onto more or fewer lines.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
}

function fit(el: HTMLTextAreaElement | null): void {
  const row = el?.parentElement;
  if (!el || !row) return;
  // Measuring needs the natural height for a moment. The row keeps its height meanwhile, or the
  // timeline above would grow, clamp its scroll position and leave the newest message covered.
  row.style.height = `${row.offsetHeight}px`;
  el.style.height = '';
  if (el.value !== '') el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  row.style.height = '';
}
