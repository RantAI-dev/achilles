import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export type ChatDialogRequest =
  | { kind: 'group'; preselectedUserIds: string[] }
  | { kind: 'dm' }
  | { kind: 'members' };

export interface ChatNavState {
  activeConversationId: string | null;
  dialog: ChatDialogRequest | null;
  openThreadRootId: string | null;
  pinsOpen: boolean;
}

const INITIAL_STATE: ChatNavState = {
  activeConversationId: null,
  dialog: null,
  openThreadRootId: null,
  pinsOpen: false,
};

let state: ChatNavState = INITIAL_STATE;
let navigated = false;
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

export function hasChatNavigated(): boolean {
  return navigated;
}

export function setActiveConversationId(id: string | null): void {
  navigated = true;
  if (state.activeConversationId === id) return;
  state = {
    ...state,
    activeConversationId: id,
    openThreadRootId: null,
    pinsOpen: false,
  };
  emit();
}

export function setOpenThread(rootId: string | null): void {
  if (state.openThreadRootId === rootId) return;
  state = { ...state, openThreadRootId: rootId };
  emit();
}

export function setPinsOpen(open: boolean): void {
  if (state.pinsOpen === open) return;
  state = { ...state, pinsOpen: open };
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
  navigated = false;
  if (
    state.activeConversationId === null &&
    state.dialog === null &&
    state.openThreadRootId === null &&
    !state.pinsOpen
  ) {
    return;
  }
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
  setOpenThread,
  setPinsOpen,
  openGroupDialog,
  openDmDialog,
  openMembersDialog,
  closeDialog: closeChatDialog,
  reset: resetChatNav,
};
