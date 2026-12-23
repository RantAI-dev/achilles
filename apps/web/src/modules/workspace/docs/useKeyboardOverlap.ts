import { useEffect, useState, type RefObject } from 'react';

/**
 * How much of the screen around `ref` the on-screen keyboard covers: iOS and Android lay it over the
 * page and resize only the visual viewport.
 */
export function useKeyboardOverlap(ref: RefObject<HTMLElement | null>, enabled: boolean): number {
  const [overlap, setOverlap] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    const screen = ref.current?.closest('[data-doc-screen]');
    if (!enabled || !view || !screen) return;
    const measure = () => {
      const covered = screen.getBoundingClientRect().bottom - view.offsetTop - view.height;
      // A pinch zoom shrinks the visual viewport too, with no keyboard in the way.
      setOverlap(view.scale > 1 ? 0 : Math.max(0, Math.round(covered)));
    };
    measure();
    view.addEventListener('resize', measure);
    view.addEventListener('scroll', measure);
    return () => {
      view.removeEventListener('resize', measure);
      view.removeEventListener('scroll', measure);
    };
  }, [ref, enabled]);
  return enabled ? overlap : 0;
}
