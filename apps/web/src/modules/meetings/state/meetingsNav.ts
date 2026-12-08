import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export interface MeetingsNavState {
  activeMeetingId: string | null;
  createDialogOpen: boolean;
}

const INITIAL_STATE: MeetingsNavState = {
  activeMeetingId: null,
  createDialogOpen: false,
};

let state: MeetingsNavState = INITIAL_STATE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getMeetingsNavSnapshot(): MeetingsNavState {
  return state;
}

export function subscribeMeetingsNav(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setActiveMeetingId(id: string | null): void {
  if (state.activeMeetingId === id) return;
  state = { ...state, activeMeetingId: id };
  emit();
}

export function setCreateDialogOpen(open: boolean): void {
  if (state.createDialogOpen === open) return;
  state = { ...state, createDialogOpen: open };
  emit();
}

export function resetMeetingsNav(): void {
  if (state.activeMeetingId === null && !state.createDialogOpen) return;
  state = INITIAL_STATE;
  emit();
}

registerStoreReset(resetMeetingsNav);

export function useMeetingsNav(): MeetingsNavState {
  return useSyncExternalStore(
    subscribeMeetingsNav,
    getMeetingsNavSnapshot,
    getMeetingsNavSnapshot
  );
}

export const meetingsNav = {
  getSnapshot: getMeetingsNavSnapshot,
  subscribe: subscribeMeetingsNav,
  setActiveMeetingId,
  setCreateDialogOpen,
  reset: resetMeetingsNav,
};
