import { useEffect, useRef } from 'react';

let opened = 0;
/** Entries of the open overlays, bottom first. They nest: You, then Bottom bar over it. */
let entries: string[] = [];
const closed = new Set<string>();

/** `page` is the mark of the address under the overlay (see `useWorkPageHistory`), which the overlay shares. */
const currentState = () => window.history.state as { phonePage?: string; page?: unknown } | null;
const currentPage = () => currentState()?.phonePage;

let leaving = false;

/**
 * For a click or submit that closes the overlay it is in and opens another address: the address takes
 * over the overlay's entry, so one Back returns to the page the overlay was opened on.
 */
export function leaveOverlay(navigate: () => void): void {
  leaving = true;
  try {
    navigate();
  } finally {
    leaving = false;
  }
}

/**
 * Adds a history entry for `url`, or takes over the entry of an overlay that is being left, or that the
 * same commit closed: a module switch unmounts the overlay just before it adds its address.
 */
export function pushAddress(url: string, state: unknown = null): void {
  const top = currentPage();
  if (top !== undefined && top === entries.at(-1) && (leaving || closed.has(top))) window.history.replaceState(state, '', url);
  else window.history.pushState(state, '', url);
}

/** Overlays opened since the last flush; each takes `replace` when it can reuse a closed page's entry. */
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
 * Lets browser back (and Android's back gesture) close an overlay instead of leaving the page under it:
 * a full-screen phone page, or a dialog or menu at any width. An open overlay owns one history entry at
 * the same URL; closing it from the overlay itself, or unmounting it while open, takes that entry away
 * again. `onBack` may return false to stay, e.g. to ask about a draft first or while a request runs.
 */
export function usePhoneBack(open: boolean, onBack: () => boolean | void): void {
  const back = useRef(onBack);
  useEffect(() => {
    back.current = onBack;
  });

  useEffect(() => {
    if (!open) return;
    let entry: string | null = null;
    let cancelled = false;
    const push = (replace = false) => {
      entry = `${Date.now()}-${++opened}`;
      entries.push(entry);
      const page = currentState()?.page;
      const state = page === undefined ? { phonePage: entry } : { phonePage: entry, page };
      if (replace) window.history.replaceState(state, '');
      else window.history.pushState(state, '');
    };
    // After the route's own effect: opened together with a module switch, this entry must sit on top.
    opening.push((replace) => {
      if (cancelled) return false;
      push(replace);
      return true;
    });
    scheduleFlush();
    const onPop = () => {
      if (!entry || currentPage() === entry) return;
      entries = entries.filter((id) => id !== entry);
      entry = null;
      if (back.current() === false) push();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      cancelled = true;
      window.removeEventListener('popstate', onPop);
      // After the route's own effect too: a link or module switch that closes the overlay has added its
      // entry by then, and going back would undo it. The flush sees that entry on top and stays.
      if (entry) {
        closed.add(entry);
        scheduleFlush();
      }
    };
  }, [open]);
}
