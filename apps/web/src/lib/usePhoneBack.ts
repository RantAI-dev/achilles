import { useEffect, useRef } from 'react';

let opened = 0;
/** Entries of the open pages, bottom first. Pages nest: You, then Bottom bar over it. */
let entries: string[] = [];
const closed = new Set<string>();

const currentPage = () => (window.history.state as { phonePage?: string } | null)?.phonePage;

/** Pages opened since the last flush; each takes `replace` when it can reuse a closed page's entry. */
let opening: Array<(replace: boolean) => boolean> = [];
let flushQueued = false;

/**
 * Runs once after the effects of a commit. Takes the entries of closed pages off the top in one
 * step, so two pages that close together leave none behind. A page that opens as another closes
 * (Reply in thread from the hold menu) takes over the closed page's entry instead: going back
 * first would land after the push and close the new page.
 */
function flush(): void {
  flushQueued = false;
  const top = entries.at(-1);
  let count = 0;
  while (entries.length > 0 && closed.has(entries.at(-1)!)) {
    closed.delete(entries.pop()!);
    count += 1;
  }
  const opens = opening;
  opening = [];
  let reuse = count > 0 && currentPage() === top;
  for (const open of opens) if (open(reuse)) reuse = false;
  // With a page reusing the top entry, closed entries under it stay; back passes through them.
  if (reuse) window.history.go(-count);
}

function scheduleFlush(): void {
  if (flushQueued) return;
  flushQueued = true;
  queueMicrotask(flush);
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
        scheduleFlush();
      }
      return;
    }
    let cancelled = false;
    const push = (replace = false) => {
      entry.current = `${Date.now()}-${++opened}`;
      entries.push(entry.current);
      if (replace) window.history.replaceState({ phonePage: entry.current }, '');
      else window.history.pushState({ phonePage: entry.current }, '');
    };
    // After the route's own effect: opened together with a module switch, this entry must sit on top.
    opening.push((replace) => {
      if (cancelled) return false;
      push(replace);
      return true;
    });
    scheduleFlush();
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
