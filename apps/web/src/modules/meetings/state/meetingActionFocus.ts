import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export interface MeetingActionFocus {
  meetingId: string;
  actionItemId: string;
  nonce: number;
}

let focus: MeetingActionFocus | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** Asks the open meeting's notes panel to open and highlight one exact action item. */
export function requestMeetingActionFocus(meetingId: string, actionItemId: string): void {
  if (!meetingId || !actionItemId) return;
  focus = { meetingId, actionItemId, nonce: ++nonce };
  emit();
}

export function clearMeetingActionFocus(expectedNonce?: number): void {
  if (!focus) return;
  if (expectedNonce !== undefined && focus.nonce !== expectedNonce) return;
  focus = null;
  emit();
}

export function getMeetingActionFocusSnapshot(): MeetingActionFocus | null {
  return focus;
}

export function subscribeMeetingActionFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMeetingActionFocus(): MeetingActionFocus | null {
  return useSyncExternalStore(
    subscribeMeetingActionFocus,
    getMeetingActionFocusSnapshot,
    getMeetingActionFocusSnapshot,
  );
}

registerStoreReset(() => {
  focus = null;
  emit();
});
