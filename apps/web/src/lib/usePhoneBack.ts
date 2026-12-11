import { useEffect, useRef } from 'react';

let opened = 0;
/** Entries of the open pages, bottom first. Pages nest: You, then Bottom bar over it. */
let entries: string[] = [];
const closed = new Set<string>();

const currentPage = () => (window.history.state as { phonePage?: string } | null)?.phonePage;

/** Takes the entries of closed pages off the top in one step, so two pages that close together leave none behind. */
function dropClosed(): void {
  const top = entries.at(-1);
  let count = 0;
  while (entries.length > 0 && closed.has(entries.at(-1)!)) {
    closed.delete(entries.pop()!);
    count += 1;
  }
  if (count > 0 && currentPage() === top) window.history.go(-count);
}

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
      if (mine) {
        closed.add(mine);
        queueMicrotask(dropClosed);
      }
      return;
    }
    let cancelled = false;
    const push = () => {
      entry.current = `${Date.now()}-${++opened}`;
      entries.push(entry.current);
      window.history.pushState({ phonePage: entry.current }, '');
    };
    // After the route's own effect: opened together with a module switch, this entry must sit on top.
    queueMicrotask(() => {
      if (!cancelled) push();
    });
    const onPop = () => {
      if (!entry.current || currentPage() === entry.current) return;
      entries = entries.filter((id) => id !== entry.current);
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
