import { useEffect, useRef } from 'react';
import type { ContextKey } from '../workTeams/contract';

/** The mark on the history entry of a Work address: which visit it is, and the focus it last had. */
interface PageMark {
  id: string;
  focus: ContextKey | null;
  user: string;
}

const readMark = () => (window.history.state as { page?: PageMark } | null)?.page;
const inWork = () => window.location.pathname.toLowerCase().startsWith('/tasks');

let marks = 0;
/** The Work address the user is on. Nothing yet after a (re)load, so its own entry counts as landed on. */
let here: string | undefined;

/**
 * Keeps the scope label in step with Back, Forward and a reload. The entry on top always carries the current
 * focus; landing on the entry of another address brings back the focus that entry carries. An overlay's
 * entry shares the mark of the address under it, so closing one is no such landing and the focus stays.
 */
export function useWorkPageHistory(
  focus: ContextKey | null,
  setFocus: (key: ContextKey | null) => void,
  user: string,
): void {
  const settle = () => {
    if (!inWork()) {
      here = undefined;
      return;
    }
    const mark = readMark();
    if (mark && mark.id !== here) {
      here = mark.id;
      if (mark.user === user && mark.focus !== focus) {
        setFocus(mark.focus);
        return;
      }
    }
    here = mark?.id ?? `${Date.now()}-${++marks}`;
    if (mark && mark.focus === focus && mark.user === user) return;
    const page: PageMark = { id: here, focus, user };
    window.history.replaceState({ ...window.history.state, page }, '');
  };
  const latest = useRef(settle);
  latest.current = settle;

  // After every render, since each navigation and each focus change renders. In a microtask, because
  // the route's own effect, which runs later than this one, may still add the entry.
  useEffect(() => {
    queueMicrotask(() => latest.current());
  });
  useEffect(() => {
    const onPop = () => latest.current();
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      // Coming back to Work from another module lands on its entry anew.
      queueMicrotask(() => {
        if (!inWork()) here = undefined;
      });
    };
  }, []);
}
