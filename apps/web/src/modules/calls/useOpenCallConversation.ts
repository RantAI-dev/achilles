import { useCallback, useSyncExternalStore } from 'react';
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
  const openChat = useCallback(() => {
    chatNav.setActiveConversationId(conversationId);
    chatNav.closeDialog();
    setAppMode('prototype');
    setActiveModule('chat');
    // The pressed button unmounts as Chat opens; land focus in the composer, not the page body.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('[aria-label="Message input"]')?.focus();
      });
    }
  }, [conversationId, setActiveModule, setAppMode]);

  return {
    canOpenChat: canAccess('chat') && listed,
    // The chat selection outlives leaving Chat, so the id alone does not mean the room is on screen.
    chatShowsConversation:
      appMode === 'prototype' && activeModule === 'chat' && activeConversationId === conversationId,
    openChat,
  };
}
