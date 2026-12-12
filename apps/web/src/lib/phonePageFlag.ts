import { useSyncExternalStore } from 'react';

/**
 * A module-level "a full-screen page is open" flag. A phone shows one page at a time, and the shell
 * hides its title bar and tab bar while a module shows one (an email, a task).
 */
export function createPhonePageFlag() {
  let open = false;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const set = (next: boolean): void => {
    if (open === next) return;
    open = next;
    listeners.forEach((fn) => fn());
  };
  const useOpen = () => useSyncExternalStore(subscribe, () => open, () => false);
  return { set, useOpen };
}
