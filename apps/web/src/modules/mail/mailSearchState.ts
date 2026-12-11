import { useSyncExternalStore } from 'react';

/**
 * Whether the phone shows the mail search field. On a phone the floating search button searches
 * mail while Mail is open, as in Gmail, so the list has no search row of its own until it is asked for.
 */
let open = false;
const listeners = new Set<() => void>();

export function setMailSearchOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const useMailSearchOpen = () => useSyncExternalStore(subscribe, () => open, () => false);
