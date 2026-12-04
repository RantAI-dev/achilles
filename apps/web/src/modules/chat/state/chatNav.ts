import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export type ChatDialogRequest =
  | { kind: 'group'; preselectedUserIds: string[] }
  | { kind: 'dm' }
  | { kind: 'members' };

export interface ChatNavState {
  activeConversationId: string | null;
  dialog: ChatDialogRequest | null;
}

const INITIAL_STATE: ChatNavState = {
  activeConversationId: null,
  dialog: null,
};

let state: ChatNavState = INITIAL_STATE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getChatNavSnapshot(): ChatNavState {
  return state;
}

export function subscribeChatNav(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setActiveConversationId(id: string | null): void {
  if (state.activeConversationId === id) return;
  state = { ...state, activeConversationId: id };
  emit();
}

export function openGroupDialog(preselectedUserIds: string[] = []): void {
  state = {
    ...state,
    dialog: { kind: 'group', preselectedUserIds: [...preselectedUserIds] },
  };
  emit();
}

export function openDmDialog(): void {
  state = { ...state, dialog: { kind: 'dm' } };
  emit();
}

export function openMembersDialog(): void {
  state = { ...state, dialog: { kind: 'members' } };
  emit();
}

export function closeChatDialog(): void {
  if (state.dialog === null) return;
  state = { ...state, dialog: null };
  emit();
}

export function resetChatNav(): void {
  if (state.activeConversationId === null && state.dialog === null) return;
  state = INITIAL_STATE;
  emit();
}

registerStoreReset(resetChatNav);

export function useChatNav(): ChatNavState {
  return useSyncExternalStore(subscribeChatNav, getChatNavSnapshot, getChatNavSnapshot);
}

export const chatNav = {
  getSnapshot: getChatNavSnapshot,
  subscribe: subscribeChatNav,
  setActiveConversationId,
  openGroupDialog,
  openDmDialog,
  openMembersDialog,
  closeDialog: closeChatDialog,
  reset: resetChatNav,
};
