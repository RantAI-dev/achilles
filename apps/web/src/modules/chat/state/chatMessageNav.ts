import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export interface ChatMessageFocus {
  conversationId: string;
  messageId: string;
  nonce: number;
}

let focus: ChatMessageFocus | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** Asks an already opening Chat room to jump to one exact message once its log is available. */
export function requestChatMessageFocus(conversationId: string, messageId: string): void {
  if (!conversationId || !messageId) return;
  focus = { conversationId, messageId, nonce: ++nonce };
  emit();
}

export function clearChatMessageFocus(expectedNonce?: number): void {
  if (!focus) return;
  if (expectedNonce !== undefined && focus.nonce !== expectedNonce) return;
  focus = null;
  emit();
}

export function getChatMessageFocusSnapshot(): ChatMessageFocus | null {
  return focus;
}

export function subscribeChatMessageFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useChatMessageFocus(): ChatMessageFocus | null {
  return useSyncExternalStore(
    subscribeChatMessageFocus,
    getChatMessageFocusSnapshot,
    getChatMessageFocusSnapshot,
  );
}

registerStoreReset(() => {
  focus = null;
  emit();
});
