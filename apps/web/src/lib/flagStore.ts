import { useSyncExternalStore } from 'react';

/** One on/off flag shared outside React's tree, such as "the phone shows an email full screen". */
export function createFlagStore() {
  let on = false;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  return {
    set(next: boolean): void {
      if (on === next) return;
      on = next;
      listeners.forEach((fn) => fn());
    },
    use: () => useSyncExternalStore(subscribe, () => on, () => false),
  };
}
