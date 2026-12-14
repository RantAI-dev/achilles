import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { Conversation } from '../../api/clients/chat';
import { useAccess } from '../../api/AccessProvider';
import { chatKeys, useChatQueryClient } from '../../api/queries/chatKeys';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { useAchilles } from '../../store/AchillesContext';
import { chatNav, useChatNav } from '../chat/state/chatNav';

export interface OpenCallConversation {
  /** Chat is accessible and the call's conversation is in the person's loaded list. */
  canOpenChat: boolean;
  /** Chat already shows the call's conversation, so opening it again would do nothing. */
  chatShowsConversation: boolean;
  openChat: () => void;
}

const NO_CONVERSATIONS: Conversation[] = [];
const FOCUS_WAIT_MS = 2000;

/**
 * The pressed button unmounts as Chat opens, so focus goes to the composer on screen, not the page
 * body. Chat may still be loading its code, and the view settles around the click (the full call
 * view closing, the conversation loading, the composer node being replaced), so focusing once is
 * not enough: keep trying within the bound until the composer verifiably holds focus, and keep
 * watching until the bound in case the node we focused is replaced. It stops once the person has
 * moved focus somewhere intentional. Not on phones, where it would raise the keyboard over the
 * conversation. Returns a cancel function.
 */
export function focusComposer(): () => void {
  if (window.matchMedia?.('(max-width: 767px)').matches) return () => {};
  const until = Date.now() + FOCUS_WAIT_MS;
  const pressed = document.activeElement;
  let frame = 0;
  let cancelled = false;
  let focused: HTMLElement | null = null;
  const attempt = () => {
    if (cancelled) return;
    const active = document.activeElement;
    const ours = active !== null && active === focused;
    // Focus on the body is nobody's choice yet: the pressed button unmounted, or the node we
    // focused was replaced. Anything else means the person moved focus; never take it back.
    if (!ours && active && active !== document.body && active !== pressed) return;
    const holdsFocus = ours && focused !== null && focused.isConnected;
    if (!holdsFocus) {
      // An open thread stays open and covers the room on narrow widths, so its own input gets the focus.
      const label =
        chatNav.getSnapshot().openThreadRootId === null ? 'Message input' : 'Thread reply input';
      const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
      if (input && !input.disabled) {
        focused = input;
        input.focus();
      }
    }
    if (Date.now() < until) frame = requestAnimationFrame(attempt);
  };
  frame = requestAnimationFrame(attempt);
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
}

/**
 * Opens the conversation a call belongs to in Chat, while the call goes on. The caller hides the
 * button when `canOpenChat` is false: no Chat access, the list has not loaded yet, or the
 * conversation is no longer in the list (for example after a removal during the call). The list
 * comes from the chat cache, as in `useCallPeople`: the dock never fetches it itself, and a cache
 * change (a removal above all) re-reads it.
 */
export function useOpenCallConversation(conversationId: string): OpenCallConversation {
  const { canAccess } = useAccess();
  const { activeModule, appMode, setActiveModule, setAppMode } = useAchilles();
  const { activeConversationId } = useChatNav();
  const client = useChatQueryClient();
  const epoch = useSessionEpoch();

  const subscribe = useCallback(
    (onChange: () => void) =>
      client.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (key[0] === 'chat' && key[1] === epoch && key[2] === 'conversations') onChange();
      }),
    [client, epoch]
  );
  const snapshot = useCallback(
    () => client.getQueryData<Conversation[]>(chatKeys.conversations(epoch)) ?? NO_CONVERSATIONS,
    [client, epoch]
  );
  const conversations = useSyncExternalStore(subscribe, snapshot, snapshot);

  const listed = conversations.some((conversation) => conversation.id === conversationId);
  const cancelFocus = useRef<() => void>(() => {});
  useEffect(() => () => cancelFocus.current(), []);
  const openChat = useCallback(() => {
    chatNav.setActiveConversationId(conversationId);
    chatNav.closeDialog();
    setAppMode('prototype');
    setActiveModule('chat');
    cancelFocus.current();
    cancelFocus.current = focusComposer();
  }, [conversationId, setActiveModule, setAppMode]);

  return {
    canOpenChat: canAccess('chat') && listed,
    // The chat selection outlives leaving Chat, so the id alone does not mean the room is on screen.
    chatShowsConversation:
      appMode === 'prototype' && activeModule === 'chat' && activeConversationId === conversationId,
    openChat,
  };
}
