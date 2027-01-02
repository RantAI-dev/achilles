import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

let active = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Whether a meeting is held (joining or live), so a failed page load never offers a page reload. */
export function setHasActiveMeeting(next: boolean): void {
  if (active === next) return;
  active = next;
  emit();
}

export function getHasActiveMeeting(): boolean {
  return active;
}

export function resetHasActiveMeeting(): void {
  setHasActiveMeeting(false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHasActiveMeeting(): boolean {
  return useSyncExternalStore(subscribe, getHasActiveMeeting, getHasActiveMeeting);
}

registerStoreReset(resetHasActiveMeeting);
