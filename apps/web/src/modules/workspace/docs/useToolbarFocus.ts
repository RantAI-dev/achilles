import { useCallback, useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from 'react';

const STEPS: Record<string, (at: number, count: number) => number> = {
  ArrowRight: (at, count) => (at + 1) % count,
  ArrowLeft: (at, count) => (at - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/**
 * One tab stop for the whole toolbar, the buttons of the parts included: they are found in the DOM,
 * so a part has nothing to register.
 */
export function useToolbarFocus() {
  const ref = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLElement | null>(null);
  const buttons = () => [...(ref.current?.querySelectorAll<HTMLElement>('button') ?? [])];

  const mark = useCallback(() => {
    const all = buttons();
    if (!current.current || !all.includes(current.current)) current.current = all[0] ?? null;
    for (const button of all) {
      const tabIndex = button === current.current ? 0 : -1;
      // Writing the same value again would wake the observer for ever.
      if (button.getAttribute('tabindex') !== String(tabIndex)) button.tabIndex = tabIndex;
    }
  }, []);

  useLayoutEffect(() => {
    mark();
    const observer = new MutationObserver(mark);
    observer.observe(ref.current!, { childList: true, subtree: true, attributes: true, attributeFilter: ['tabindex'] });
    return () => observer.disconnect();
  }, [mark]);

  return {
    ref,
    focus: useCallback(() => current.current?.focus(), []),
    onFocus(event: FocusEvent) {
      if (!buttons().includes(event.target as HTMLElement)) return;
      current.current = event.target as HTMLElement;
      mark();
    },
    onKeyDown(event: KeyboardEvent) {
      const all = buttons();
      const at = all.indexOf(event.target as HTMLElement);
      const step = STEPS[event.key];
      if (at < 0 || !step) return;
      event.preventDefault();
      all[step(at, all.length)].focus();
    },
  };
}
