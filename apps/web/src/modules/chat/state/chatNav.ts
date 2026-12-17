import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';
import { startLiveRoomSession } from './liveRoomSession';

export type ChatDialogRequest =
  | { kind: 'group'; preselectedUserIds: string[]; fromDm?: boolean }
  | { kind: 'dm' }
  | { kind: 'members' };

export interface ChatNavState {
  activeConversationId: string | null;
  dialog: ChatDialogRequest | null;
  openThreadRootId: string | null;
  pinsOpen: boolean;
  groupInfoOpen: boolean;
}

const INITIAL_STATE: ChatNavState = {
  activeConversationId: null,
  dialog: null,
  openThreadRootId: null,
  pinsOpen: false,
  groupInfoOpen: false,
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
  if (id) startLiveRoomSession(id);
  state = {
    ...state,
    activeConversationId: id,
    openThreadRootId: null,
    pinsOpen: false,
    groupInfoOpen: false,
  };
  emit();
}

// The room's side panel shows one of: the open thread, the pinned list, or group info.
export function setOpenThread(rootId: string | null): void {
  if (state.openThreadRootId === rootId && (rootId === null || !state.groupInfoOpen)) return;
  state = {
    ...state,
    openThreadRootId: rootId,
    groupInfoOpen: rootId === null ? state.groupInfoOpen : false,
  };
  emit();
}

export function setPinsOpen(open: boolean): void {
  if (state.pinsOpen === open && (!open || !state.groupInfoOpen)) return;
  state = { ...state, pinsOpen: open, groupInfoOpen: open ? false : state.groupInfoOpen };
  emit();
}

export function setGroupInfoOpen(open: boolean): void {
  if (state.groupInfoOpen === open && (!open || (state.openThreadRootId === null && !state.pinsOpen))) return;
  state = open
    ? { ...state, groupInfoOpen: true, openThreadRootId: null, pinsOpen: false }
    : { ...state, groupInfoOpen: false };
  emit();
}

/** Closes the pins or group info panel, whichever is open; false when neither was. */
export function closeSidePanel(): boolean {
  if (!state.pinsOpen && !state.groupInfoOpen) return false;
  state = { ...state, pinsOpen: false, groupInfoOpen: false };
  emit();
  return true;
}

/** `fromDm`: opened from New chat, so closing it without creating goes back to New chat. */
export function openGroupDialog(preselectedUserIds: string[] = [], options: { fromDm?: boolean } = {}): void {
  state = {
    ...state,
    dialog: { kind: 'group', preselectedUserIds: [...preselectedUserIds], ...(options.fromDm ? { fromDm: true } : {}) },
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
    !state.pinsOpen &&
    !state.groupInfoOpen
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
  setGroupInfoOpen,
  closeSidePanel,
  openGroupDialog,
  openDmDialog,
  openMembersDialog,
  closeDialog: closeChatDialog,
  reset: resetChatNav,
};
