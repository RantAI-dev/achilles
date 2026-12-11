import { useSyncExternalStore } from 'react';

/**
 * Whether the phone shows an email full screen. Desktop always shows the list and the reading pane
 * side by side; a phone shows one at a time, and the shell hides its tab bar while an email is open.
 */
let open = false;
const listeners = new Set<() => void>();

export function setMailReaderOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const useMailReaderOpen = () => useSyncExternalStore(subscribe, () => open, () => false);
