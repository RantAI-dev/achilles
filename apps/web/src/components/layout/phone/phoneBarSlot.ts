import { useEffect, useSyncExternalStore } from 'react';

/**
 * Lets a page add round buttons to the phone title bar (left of Search) and name itself there, as Mail
 * names its folder. The bar renders an empty container and registers it here; the page portals into it.
 */
let slot: HTMLElement | null = null;
let title: string | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** Ref callback for the bar's container. */
export function registerPhoneBarSlot(el: HTMLElement | null): void {
  if (slot === el) return;
  slot = el;
  emit();
}

/** The container to portal a page's buttons into; null until the bar has mounted (and off a phone). */
export function usePhoneBarSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slot, () => null);
}

/** The title a page gave the bar, or null to keep the app's own. */
export function usePhoneBarTitleOverride(): string | null {
  return useSyncExternalStore(subscribe, () => title, () => null);
}

/** Names the page in the bar while mounted. */
export function usePhoneBarTitle(next: string | null): void {
  useEffect(() => {
    title = next;
    emit();
    return () => {
      if (title === next) {
        title = null;
        emit();
      }
    };
  }, [next]);
}
