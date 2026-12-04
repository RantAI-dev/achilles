import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { sendMessage, type Message, type SendMentions } from '../../../api/clients/chat';
import {
  getMessage,
  listPins,
  listReplies,
  pin as pinApi,
  react as reactApi,
  unpin as unpinApi,
  unreact as unreactApi,
} from '../../../api/clients/chatMessageActions';
import { formatMutationError } from '../../../api/errors';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { EMPTY_LOG, type MessageLog } from './messageLog';
import { refreshIfArchived } from './archivedRefresh';
import { defaultIdempotencyKey } from './messagePatches';
import {
  applyThreadCreated,
  catchUpThreadReplies,
  EMPTY_THREAD_LOG,
  mergeThreadPage,
  messageQueryKey,
  patchMessageInCaches,
  patchReactionSetInCaches,
  pinsQueryKey,
  type PinsLog,
  type ThreadLog,
  threadNeedsCatchUp,
  threadQueryKey,
} from './threadLog';
import { useChatActions, useHasChatSync } from './useChat';

const PAGE_LIMIT = 50;

export interface MessageActions {
  react(messageId: string, emoji: string): Promise<void>;
  unreact(messageId: string, emoji: string): Promise<void>;
  pin(messageId: string): Promise<void>;
  unpin(messageId: string): Promise<void>;
}

/** Mutations for reactions and pins, patching cached logs by `rev` and reporting errors via toast. */
export function useMessageActions(conversationId: string): MessageActions {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  const react = useCallback(
    async (messageId: string, emoji: string): Promise<void> => {
      if (!conversationId) return;
      try {
        const set = await reactApi(transport, conversationId, messageId, emoji);
        patchReactionSetInCaches(queryClient, epoch, conversationId, set);
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  const unreact = useCallback(
    async (messageId: string, emoji: string): Promise<void> => {
      if (!conversationId) return;
      try {
        const set = await unreactApi(transport, conversationId, messageId, emoji);
        patchReactionSetInCaches(queryClient, epoch, conversationId, set);
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  const pin = useCallback(
    async (messageId: string): Promise<void> => {
      if (!conversationId) return;
      try {
        const msg = await pinApi(transport, conversationId, messageId);
        patchMessageInCaches(queryClient, epoch, conversationId, msg);
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  const unpin = useCallback(
    async (messageId: string): Promise<void> => {
      if (!conversationId) return;
      try {
        const msg = await unpinApi(transport, conversationId, messageId);
        patchMessageInCaches(queryClient, epoch, conversationId, msg);
      } catch (err) {
        refreshIfArchived(err, queryClient, epoch);
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  return useMemo(() => ({ react, unreact, pin, unpin }), [react, unreact, pin, unpin]);
}

export interface UseThreadResult {
  root: Message | null;
  replies: Message[];
  loading: boolean;
  hasOlder: boolean;
  loadOlder(): void;
  send(body: string, attachmentIds?: string[], mentions?: SendMentions): Promise<void>;
}

/** Loads, catches up, paginates, and sends replies for an open thread panel. */
export function useThread(conversationId: string, rootId: string | null): UseThreadResult {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const chatActions = useChatActions();
  const hasChatSync = useHasChatSync();
  const chatAllowed = canAccess('chat');
  const [loadingOlder, setLoadingOlder] = useState(false);

  const messageLogQuery = useQuery<MessageLog>(
    {
      queryKey: chatKeys.messages(epoch, conversationId),
      queryFn: () => EMPTY_LOG,
      enabled: false,
    },
    queryClient
  );

  const rootInLog = useMemo(
    () =>
      rootId
        ? messageLogQuery.data?.messages.find((m) => m.id === rootId) ?? null
        : null,
    [messageLogQuery.data, rootId]
  );

  const rootFallbackQuery = useQuery<Message>(
    {
      queryKey: messageQueryKey(epoch, conversationId, rootId ?? ''),
      queryFn: ({ signal }) => getMessage(transport, conversationId, rootId!, signal),
      enabled: Boolean(conversationId && rootId) && !rootInLog && chatAllowed,
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  const root = useMemo(() => {
    const fallback = rootFallbackQuery.data ?? null;
    if (rootInLog && fallback) {
      return fallback.rev > rootInLog.rev ? fallback : rootInLog;
    }
    return rootInLog ?? fallback;
  }, [rootInLog, rootFallbackQuery.data]);

  const threadQuery = useQuery<ThreadLog>(
    {
      queryKey: threadQueryKey(epoch, conversationId, rootId ?? ''),
      queryFn: async ({ signal }) => {
        const page = await listReplies(
          transport,
          conversationId,
          rootId!,
          { beforeSeq: Number.MAX_SAFE_INTEGER, limit: PAGE_LIMIT },
          signal
        );
        const existing =
          queryClient.getQueryData<ThreadLog>(threadQueryKey(epoch, conversationId, rootId!)) ??
          EMPTY_THREAD_LOG(rootId!);
        return mergeThreadPage(existing, page.data, page.nextCursor);
      },
      enabled: Boolean(conversationId && rootId) && chatAllowed,
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  const catchUpInFlightRef = useRef<string | null>(null);
  const catchUpNeeded =
    threadQuery.data && root ? threadNeedsCatchUp(threadQuery.data, root) : null;

  useEffect(() => {
    if (!conversationId || !rootId || !catchUpNeeded) return;
    const token = `${conversationId}:${rootId}:${catchUpNeeded.afterSeq}`;
    if (catchUpInFlightRef.current === token) return;
    catchUpInFlightRef.current = token;
    let cancelled = false;
    void catchUpThreadReplies(transport, queryClient, epoch, conversationId, rootId, () => cancelled)
      .catch(() => {})
      .finally(() => {
        if (catchUpInFlightRef.current === token) {
          catchUpInFlightRef.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [transport, queryClient, epoch, conversationId, rootId, catchUpNeeded]);

  const loadOlder = useCallback(() => {
    if (!conversationId || !rootId || loadingOlder) return;
    const current = queryClient.getQueryData<ThreadLog>(
      threadQueryKey(epoch, conversationId, rootId)
    );
    if (!current || !current.hasOlder || !current.olderCursor) return;
    const cursor = current.olderCursor;
    setLoadingOlder(true);
    void listReplies(transport, conversationId, rootId, { cursor, limit: PAGE_LIMIT })
      .then((page) => {
        queryClient.setQueryData<ThreadLog>(
          threadQueryKey(epoch, conversationId, rootId),
          (prev) => (prev ? mergeThreadPage(prev, page.data, page.nextCursor) : prev)
        );
      })
      .catch((err) => {
        toast.error(formatMutationError(err));
      })
      .finally(() => {
        setLoadingOlder(false);
      });
  }, [transport, queryClient, epoch, conversationId, rootId, loadingOlder]);

  const send = useCallback(
    async (body: string, attachmentIds: string[] = [], mentions?: SendMentions): Promise<void> => {
      if (!conversationId || !rootId) return;
      try {
        const msg = hasChatSync
          ? await chatActions.send(conversationId, body, attachmentIds, rootId, mentions)
          : await sendMessage(
              transport,
              conversationId,
              defaultIdempotencyKey(),
              body,
              attachmentIds,
              rootId,
              mentions
            );
        if (!msg) {
          toast.error('Could not send reply. Try again.');
          return;
        }
        const tKey = threadQueryKey(epoch, conversationId, rootId);
        queryClient.setQueryData<ThreadLog>(tKey, (prev) =>
          prev ? applyThreadCreated(prev, msg) : prev
        );
      } catch (err) {
        toast.error(formatMutationError(err));
      }
    },
    [conversationId, rootId, hasChatSync, chatActions, transport, epoch, queryClient]
  );

  return {
    root,
    replies: threadQuery.data?.replies ?? [],
    loading: threadQuery.isLoading || loadingOlder,
    hasOlder: threadQuery.data?.hasOlder ?? false,
    loadOlder,
    send,
  };
}

export interface UsePinsResult {
  pins: Message[];
  loading: boolean;
  hasMore: boolean;
  loadMore(): void;
}

/** Loads and paginates pinned messages when the pins drawer/panel is open. */
export function usePins(conversationId: string, open: boolean): UsePinsResult {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const [loadingMore, setLoadingMore] = useState(false);

  const pinsQuery = useQuery<PinsLog>(
    {
      queryKey: pinsQueryKey(epoch, conversationId),
      queryFn: async ({ signal }) => {
        const page = await listPins(transport, conversationId, { limit: PAGE_LIMIT }, signal);
        return { pins: page.data, nextCursor: page.nextCursor, loaded: true };
      },
      enabled: Boolean(conversationId) && open && canAccess('chat'),
      refetchOnWindowFocus: false,
    },
    queryClient
  );

  const loadMore = useCallback(() => {
    if (!conversationId || !open || loadingMore) return;
    const current = queryClient.getQueryData<PinsLog>(pinsQueryKey(epoch, conversationId));
    if (!current || !current.nextCursor) return;
    const cursor = current.nextCursor;
    setLoadingMore(true);
    void listPins(transport, conversationId, { cursor, limit: PAGE_LIMIT })
      .then((page) => {
        queryClient.setQueryData<PinsLog>(pinsQueryKey(epoch, conversationId), (prev) => {
          if (!prev) return prev;
          const byId = new Map(prev.pins.map((m) => [m.id, m]));
          for (const m of page.data) {
            const existing = byId.get(m.id);
            if (!existing || m.rev > existing.rev) {
              byId.set(m.id, m);
            }
          }
          return {
            pins: [...byId.values()],
            nextCursor: page.nextCursor,
            loaded: true,
          };
        });
      })
      .catch((err) => {
        toast.error(formatMutationError(err));
      })
      .finally(() => {
        setLoadingMore(false);
      });
  }, [transport, queryClient, epoch, conversationId, open, loadingMore]);

  return {
    pins: pinsQuery.data?.pins ?? [],
    loading: pinsQuery.isLoading || loadingMore,
    hasMore: Boolean(pinsQuery.data?.nextCursor),
    loadMore,
  };
}

/** Resolves a message from loaded logs or fetches it via route 14 when not currently loaded. */
export function useJumpToMessage(
  conversationId: string
): (messageId: string) => Promise<Message | null> {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useCallback(
    async (messageId: string): Promise<Message | null> => {
      if (!conversationId || !messageId) return null;

      const mainLog = queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId));
      const inMain = mainLog?.messages.find((m) => m.id === messageId);
      if (inMain) return inMain;

      const threadQueries = queryClient.getQueriesData<ThreadLog>({
        queryKey: ['chat', epoch, 'thread', conversationId],
      });
      for (const [, tLog] of threadQueries) {
        const inThread = tLog?.replies.find((m) => m.id === messageId);
        if (inThread) return inThread;
      }

      try {
        const msg = await getMessage(transport, conversationId, messageId);
        queryClient.setQueryData<Message>(messageQueryKey(epoch, conversationId, messageId), msg);
        return msg;
      } catch (err) {
        toast.error(formatMutationError(err));
        return null;
      }
    },
    [transport, queryClient, epoch, conversationId]
  );
}
