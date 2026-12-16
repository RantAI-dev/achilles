import { useCallback, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import type { Conversation } from '../../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { parseAppRoute } from '../../../lib/routing';
import type { AppMode, ModuleId } from '../../../types/achilles';
import { chatNav, subscribeChatNav } from './chatNav';
import { CHAT_LIST_PATH, chatRoomPath, historyStateFor } from './chatRouteHistory';

export const UNAVAILABLE_CONVERSATION_MESSAGE = "This conversation isn't available.";

export interface ChatRouteSync {
  /** The room the path should show: a pending id from the URL, else the open room. */
  pathChatId: () => string | null;
}

interface ChatRouteSyncArgs {
  appMode: AppMode;
  activeModule: ModuleId;
}

/**
 * Keeps the open chat room in the path (`/chat/<id>`).
 *
 * - A user action on a room (sidebar, dialogs, notification) pushes one entry.
 * - A system exit (room removed or dissolved, or a rejected id) replaces the entry with `/chat`.
 * - An id from the URL (cold load or popstate) is held as pending. It reaches chatNav only after the
 *   conversations query has loaded and lists it, because the list is the membership truth. Otherwise
 *   the URL goes to `/chat`, the list shows, and one toast says the conversation is not available.
 *
 * AchillesContext writes the module's own path and calls `pathChatId` to include the room in it.
 */
export function useChatRouteSync({ appMode, activeModule }: ChatRouteSyncArgs): ChatRouteSync {
  const queryClient = useChatQueryClient();
  const epoch = useSessionEpoch();
  const inChat = appMode === 'prototype' && activeModule === 'chat';
  const inChatRef = useRef(inChat);
  inChatRef.current = inChat;

  // Read the URL once, at the first render, so the first route write sees the pending id.
  const pending = useRef<string | null | undefined>(undefined);
  if (pending.current === undefined) {
    const parsed = typeof window === 'undefined' ? null : parseAppRoute(window.location.pathname);
    pending.current = parsed?.appMode === 'prototype' && parsed.activeModule === 'chat' ? parsed.chatConversationId : null;
  }

  // Set only by setSystemConversation: the next chatNav change came from the URL or a validation, not a user action.
  const origin = useRef<'user' | 'system'>('user');
  const lastId = useRef<string | null>(chatNav.getSnapshot().activeConversationId);
  // Rooms this session left, closed or lost. On a phone, Details sits on its own history entry above the
  // room's, so one Back after the room goes away lands on the room's old address: that is no news to the user.
  const leftRooms = useRef(new Set<string>());

  const pathChatId = useCallback(
    () => pending.current ?? chatNav.getSnapshot().activeConversationId,
    []
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onNavChanged = () => {
      const id = chatNav.getSnapshot().activeConversationId;
      if (id === lastId.current) return;
      if (id === null && lastId.current !== null) leftRooms.current.add(lastId.current);
      lastId.current = id;
      const source = origin.current;
      origin.current = 'user';
      if (source === 'user') pending.current = null;
      if (!inChatRef.current) return;
      const target = chatRoomPath(id);
      if (window.location.pathname === target) return;
      if (source === 'user' && id !== null) {
        window.history.pushState(historyStateFor(target), '', target);
      } else {
        window.history.replaceState(historyStateFor(target), '', target);
      }
    };
    return subscribeChatNav(onNavChanged);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const key = chatKeys.conversations(epoch);

    const setSystemConversation = (id: string | null) => {
      origin.current = 'system';
      try {
        chatNav.setActiveConversationId(id);
      } finally {
        origin.current = 'user';
      }
    };

    // The id is not a member as far as we can tell: show the list with one message and drop the room from the URL.
    const rejectPending = () => {
      const quiet = pending.current != null && leftRooms.current.has(pending.current);
      pending.current = null;
      setSystemConversation(null);
      if (window.location.pathname !== CHAT_LIST_PATH) {
        window.history.replaceState(null, '', CHAT_LIST_PATH);
      }
      if (!quiet) toast(UNAVAILABLE_CONVERSATION_MESSAGE);
    };

    const tryApply = () => {
      const id = pending.current;
      if (id === null || id === undefined || !inChat) return;
      // A failed list says nothing about membership, so the id stays pending: the pane offers "Try again",
      // and the room opens once the list loads.
      const list = queryClient.getQueryData<Conversation[]>(key);
      if (!list) return;
      if (list.some((conversation) => conversation.id === id)) {
        pending.current = null;
        setSystemConversation(id);
        return;
      }
      // Not found, not a member and dissolved look the same from here, so they get the same message.
      rejectPending();
    };

    const onPopState = () => {
      const parsed = parseAppRoute(window.location.pathname);
      if (parsed.appMode !== 'prototype' || parsed.activeModule !== 'chat') return;
      if (parsed.chatConversationId === null) {
        pending.current = null;
        setSystemConversation(null);
        return;
      }
      pending.current = parsed.chatConversationId;
      tryApply();
    };

    window.addEventListener('popstate', onPopState);
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      if (pending.current != null) tryApply();
    });
    tryApply();
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubscribe();
    };
  }, [queryClient, epoch, inChat]);

  return { pathChatId };
}
