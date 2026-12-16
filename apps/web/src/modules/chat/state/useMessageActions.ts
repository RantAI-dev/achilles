import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { cardAction as cardActionApi, postCard, removeMember } from '../../../api/clients/chatCards';
import { sendMessage, type Conversation, type Member, type Message, type SendMentions } from '../../../api/clients/chat';
import {
  getMessage,
  listPins,
  listReplies,
  pin as pinApi,
  react as reactApi,
  unpin as unpinApi,
  unreact as unreactApi,
} from '../../../api/clients/chatMessageActions';
import { formatMutationError, isApiError } from '../../../api/errors';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { advanceLoadedSeq, mergeDedupeAndSort, type MessageLog } from './messageLog';
import { listAttachmentPreview } from '../../../lib/notifications/messagePreview';
import { refreshIfArchived } from './archivedRefresh';
import { defaultIdempotencyKey } from './messagePatches';
import { markMessageLive } from './liveMessages';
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
import { useChatActions, useHasChatSync, useMessageLog } from './useChat';

const PAGE_LIMIT = 50;

export interface MessageActions {
  react(messageId: string, emoji: string): Promise<void>;
  unreact(messageId: string, emoji: string): Promise<void>;
  pin(messageId: string): Promise<void>;
  unpin(messageId: string): Promise<void>;
  cardAction(messageId: string, actionId: string, value?: unknown): Promise<void>;
  removeMember(userId: string): Promise<void>;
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

  const cardAction = useCallback(
    async (messageId: string, actionId: string, value?: unknown): Promise<void> => {
      if (!conversationId) return;
      try {
        const msg = await cardActionApi(transport, conversationId, messageId, actionId, value);
        patchMessageInCaches(queryClient, epoch, conversationId, msg);
      } catch (err) {
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  const removeMemberFn = useCallback(
    async (userId: string): Promise<void> => {
      if (!conversationId) return;
      try {
        await removeMember(transport, conversationId, userId);
        queryClient.setQueryData<Member[]>(
          chatKeys.members(epoch, conversationId),
          (prev) => (prev ? prev.filter((m) => m.userId !== userId) : prev)
        );
      } catch (err) {
        toast.error(formatMutationError(err));
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  return useMemo(
    () => ({ react, unreact, pin, unpin, cardAction, removeMember: removeMemberFn }),
    [react, unreact, pin, unpin, cardAction, removeMemberFn]
  );
}

export interface UseThreadResult {
  root: Message | null;
  replies: Message[];
  loading: boolean;
  hasOlder: boolean;
  loadOlder(): void;
  /** The same page load as `loadOlder`, awaitable so a quote jump can page step by step. */
  loadOlderPage(): Promise<void>;
  send(
    body: string,
    attachmentIds?: string[],
    mentions?: SendMentions,
    replyToMessageId?: string | null
  ): Promise<Message | null>;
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

  // The room's log, read through its one owner so a refetch never runs a stand-in queryFn (W2-21).
  const messageLogQuery = useMessageLog(conversationId, { enabled: false });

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

  const loadOlderPage = useCallback((): Promise<void> => {
    if (!conversationId || !rootId || loadingOlder) return Promise.resolve();
    const current = queryClient.getQueryData<ThreadLog>(
      threadQueryKey(epoch, conversationId, rootId)
    );
    if (!current || !current.hasOlder || !current.olderCursor) return Promise.resolve();
    const cursor = current.olderCursor;
    setLoadingOlder(true);
    return listReplies(transport, conversationId, rootId, { cursor, limit: PAGE_LIMIT })
      .then((page) => {
        queryClient.setQueryData<ThreadLog>(
          threadQueryKey(epoch, conversationId, rootId),
          (prev) => (prev ? mergeThreadPage(prev, page.data, page.nextCursor) : prev)
        );
      })
      .finally(() => {
        setLoadingOlder(false);
      });
  }, [transport, queryClient, epoch, conversationId, rootId, loadingOlder]);

  // The panel's Load-older button stays fire-and-forget so `act(() => thread.loadOlder())` in
  // tests keeps its synchronous shape; only the quote jump awaits the page.
  const loadOlder = useCallback((): void => {
    loadOlderPage().catch((err) => {
      toast.error(formatMutationError(err));
    });
  }, [loadOlderPage]);

  const send = useCallback(
    async (
      body: string,
      attachmentIds: string[] = [],
      mentions?: SendMentions,
      replyToMessageId?: string | null
    ): Promise<Message | null> => {
      if (!conversationId || !rootId) return null;
      try {
        const msg = hasChatSync
          ? await chatActions.send(conversationId, body, attachmentIds, rootId, mentions, replyToMessageId)
          : await sendMessage(
              transport,
              conversationId,
              defaultIdempotencyKey(),
              body,
              attachmentIds,
              rootId,
              mentions,
              replyToMessageId
            );
        if (!msg) {
          toast.error('Could not send reply. Try again.');
          return null;
        }
        const tKey = threadQueryKey(epoch, conversationId, rootId);
        queryClient.setQueryData<ThreadLog>(tKey, (prev) =>
          prev ? applyThreadCreated(prev, msg) : prev
        );
        return msg;
      } catch (err) {
        toast.error(formatMutationError(err));
        return null;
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
    loadOlderPage,
    send,
  };
}

export interface UsePinsResult {
  pins: Message[];
  loading: boolean;
  hasMore: boolean;
  /** The first page failed; `retry` asks again. */
  failed: boolean;
  retry(): void;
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
    failed: pinsQuery.isError,
    retry: () => void pinsQuery.refetch(),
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
        // W2-13: a message hidden by the cut answers 404, the same as an unknown one. The room still opens.
        if (isApiError(err) && err.status === 404) {
          toast('That message is not available to you.');
          return null;
        }
        toast.error(formatMutationError(err));
        return null;
      }
    },
    [transport, queryClient, epoch, conversationId]
  );
}

/** Posts a card and appends it to the conversation log so the new poll appears immediately. */
export function usePostCard(conversationId: string): {
  postCard(input: { cardType: string; input: unknown; idempotencyKey: string }): Promise<Message>;
  isPending: boolean;
} {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const [isPending, setIsPending] = useState(false);

  const post = useCallback(
    async (args: { cardType: string; input: unknown; idempotencyKey: string }): Promise<Message> => {
      if (!conversationId) throw new Error('No conversation.');
      setIsPending(true);
      try {
        const msg = await postCard(transport, conversationId, args.cardType, args.input, args.idempotencyKey);
        queryClient.setQueryData<MessageLog>(chatKeys.messages(epoch, conversationId), (prev) => {
          const base = prev ?? {
            messages: [],
            loadedSeq: 0,
            olderCursor: null,
            hasOlder: false,
            pending: [],
            loaded: false,
          };
          const exists = base.messages.some((m) => m.id === msg.id || m.seq === msg.seq);
          if (exists) return base;
          const messages = mergeDedupeAndSort(base.messages, [msg]);
          const loadedSeq = base.loaded
            ? advanceLoadedSeq(messages, base.loadedSeq)
            : base.loadedSeq;
          return { ...base, messages, loadedSeq };
        });
        // An own send: the card bubble enters live. Cards have no pending bubble, so unlike text
        // sends this is the one animation they get; the later socket frame is a cache no-op.
        if (queryClient.getQueryData<MessageLog>(chatKeys.messages(epoch, conversationId))?.loaded) {
          markMessageLive(queryClient, epoch, conversationId, msg.id);
        }
        queryClient.setQueryData<Conversation[]>(
          chatKeys.conversations(epoch),
          (prev) => {
            const list = prev ?? [];
            const idx = list.findIndex((c) => c.id === conversationId);
            if (idx === -1) return prev;
            const existing = list[idx];
            const next = {
              ...existing,
              lastSeq: Math.max(existing.lastSeq, msg.seq),
              lastMessageAt: msg.createdAt,
              lastMessage: {
                id: msg.id,
                seq: msg.seq,
                senderId: msg.senderId,
                senderDisplayName: existing.lastMessage?.senderDisplayName ?? '',
                body: msg.body.slice(0, 200),
                attachmentCount: msg.attachments.length,
                attachmentPreview: listAttachmentPreview(msg.body, msg.attachments),
                createdAt: msg.createdAt,
                kind: msg.kind,
                threadRootId: msg.threadRootId,
                system: msg.system ?? null,
              },
            };
            const rest = [...list];
            rest.splice(idx, 1);
            return [next, ...rest];
          }
        );
        return msg;
      } finally {
        setIsPending(false);
      }
    },
    [transport, queryClient, epoch, conversationId]
  );

  return { postCard: post, isPending };
}
