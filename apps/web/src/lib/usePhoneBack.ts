import { useEffect, useRef } from 'react';

let opened = 0;
const currentPage = () => (window.history.state as { phonePage?: string } | null)?.phonePage;

/**
 * Lets browser back (and Android's back gesture) close a full-screen phone page instead of leaving
 * the module. An open page owns one history entry at the same URL; closing it from the page itself
 * takes that entry away again. `onBack` may return false to stay, e.g. to ask about a draft first.
 */
export function usePhoneBack(open: boolean, onBack: () => boolean | void): void {
  const back = useRef(onBack);
  useEffect(() => {
    back.current = onBack;
  });
  const entry = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      const mine = entry.current;
      entry.current = null;
      // After the route's own effect too: a link that closes the page and opens another has added its
      // entry by then, and going back would undo it.
      if (mine) queueMicrotask(() => currentPage() === mine && window.history.back());
      return;
    }
    let cancelled = false;
    const push = () => {
      entry.current = `${Date.now()}-${++opened}`;
      window.history.pushState({ phonePage: entry.current }, '');
    };
    // After the route's own effect: opened together with a module switch, this entry must sit on top.
    queueMicrotask(() => {
      if (!cancelled) push();
    });
    const onPop = () => {
      if (!entry.current || currentPage() === entry.current) return;
      entry.current = null;
      if (back.current() === false) push();
    };
    window.addEventListener('popstate', onPop);
    // No history.back() on unmount: the module switch that caused it adds its entry right after.
    return () => {
      cancelled = true;
      window.removeEventListener('popstate', onPop);
    };
  }, [open]);
}
