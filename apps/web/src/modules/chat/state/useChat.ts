import { useMutation, useQueries, useQuery, type QueryClient } from '@tanstack/react-query';
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useRuntime, useFeatureTransport, useSessionEpoch } from '../../../api/RuntimeProvider';
import { fetchDownload, uploadFile, type BlobResource, type UploadSource } from '../../../api/clients/blobs';
import {
  addMembers,
  createConversation,
  getAttachmentDownload,
  listConversations,
  listMembers,
  type Conversation,
  type Member,
} from '../../../api/clients/chat';
import { listExternalContacts, type ExternalContact } from '../../../api/clients/contacts';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { dirKeys, useDirectoryQueryClient } from '../../../api/queries/queryKeys';
import { useExternalContacts } from '../../../api/queries/useContacts';
import { noopWs } from '../../../api/ws';
import type { Transport } from '../../../api/http';
import { useSession } from '../../../auth/SessionContext';
import { registerStoreReset } from '../../../store/resetRegistry';
import { useUiStore } from '../../../store/uiStore';
import { useChatNav } from './chatNav';
import { setDraftUploadDeps } from './composerDrafts';
import {
  createChatSync,
  upsertConversation,
  type ChatSync,
} from './chatSync';
import { refreshIfArchived } from './archivedRefresh';
import { mergeServerConversations } from './conversationList';
import { useDocumentVisible } from './useDocumentVisible';
import { EMPTY_LOG, type MessageLog } from './messageLog';

export type ChatActions = Omit<ChatSync, 'start' | 'stop'>;

const NOOP_CHAT_ACTIONS: ChatActions = {
  loadConversations: async () => [],
  loadLatest: async () => EMPTY_LOG,
  loadOlder: async () => EMPTY_LOG,
  send: async () => null,
  retry: async () => null,
  markRead: () => {},
  leave: async () => {},
  idle: async () => {},
};

const ChatSyncContext = createContext<ChatActions>(NOOP_CHAT_ACTIONS);
const ChatSyncActiveContext = createContext(false);
const ChatSelfUserIdContext = createContext('');

/**
 * Mounts one `ChatSync` per runtime and session epoch and owns the WebSocket connection lifecycle
 * while `canAccess('chat')` is true.
 */
export function ChatSyncProvider({
  selfUserId,
  children,
}: {
  selfUserId?: string;
  children: ReactNode;
}) {
  const runtime = useRuntime();
  const { canAccess, route } = useAccess();
  const chatAllowed = canAccess('chat');
  const chatRoute = route('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const { me } = useSession();
  const effectiveUserId = selfUserId ?? me?.user.id ?? '';
  const ws = runtime.ws ?? noopWs;

  const { activeConversationId, openThreadRootId, pinsOpen } = useChatNav();
  const activeIdRef = useRef<string | null>(activeConversationId);
  activeIdRef.current = activeConversationId;
  const openThreadRootIdRef = useRef<string | null>(openThreadRootId);
  openThreadRootIdRef.current = openThreadRootId;
  const pinsOpenRef = useRef<boolean>(pinsOpen);
  pinsOpenRef.current = pinsOpen;

  // A conversation counts as open only while the Chat module is the active module and the document is
  // visible; chatNav keeps the last-opened id after the user leaves Chat, and without this gate a
  // message arriving in that channel would never count as unread (review fix 1).
  const activeModule = useUiStore((s) => s.activeModule);
  const chatModuleActiveRef = useRef(activeModule === 'chat');
  chatModuleActiveRef.current = activeModule === 'chat';
  const documentVisible = useDocumentVisible();
  const documentVisibleRef = useRef(documentVisible);
  documentVisibleRef.current = documentVisible;

  // Stabilize transport per runtime because router.forFeature returns a fresh wrapper per call.
  const transport = useMemo(() => runtime.router.forFeature('chat'), [runtime]);
  const external = useMemo(() => runtime.router.external('chat'), [runtime]);

  useEffect(() => {
    if (!chatAllowed) return;
    return setDraftUploadDeps({ transport, external });
  }, [chatAllowed, transport, external]);

  const sync = useMemo(() => {
    if (!chatAllowed) return null;
    return createChatSync({
      transport,
      ws,
      queryClient,
      epoch,
      selfUserId: effectiveUserId,
      isConversationActive: (id) =>
        activeIdRef.current === id &&
        chatModuleActiveRef.current &&
        documentVisibleRef.current,
      getResyncTarget: () => ({
        openConversationId: activeIdRef.current,
        openThreadRootId: openThreadRootIdRef.current,
        pinsOpen: pinsOpenRef.current,
      }),
    });
  }, [chatAllowed, chatRoute, transport, ws, queryClient, epoch, effectiveUserId]);

  useEffect(() => {
    if (!sync) return;
    sync.start();
    ws.connect();
    return () => {
      sync.stop();
      ws.disconnect();
    };
  }, [sync, ws]);

  const actions = useMemo<ChatActions>(() => {
    if (!sync) return NOOP_CHAT_ACTIONS;
    return {
      loadConversations: () => sync.loadConversations(),
      loadLatest: (id) => sync.loadLatest(id),
      loadOlder: (id) => sync.loadOlder(id),
      send: (id, body, attachmentIds, threadRootId, mentions, replyToMessageId) =>
        sync.send(id, body, attachmentIds, threadRootId, mentions, replyToMessageId),
      retry: (id, key) => sync.retry(id, key),
      markRead: (id) => sync.markRead(id),
      leave: (id, transferTo) => sync.leave(id, transferTo),
      idle: () => sync.idle(),
    };
  }, [sync]);

  return createElement(
    ChatSelfUserIdContext.Provider,
    { value: effectiveUserId },
    createElement(
      ChatSyncActiveContext.Provider,
      { value: sync !== null },
      createElement(ChatSyncContext.Provider, { value: actions }, children)
    )
  );
}

export function useChatActions(): ChatActions {
  return useContext(ChatSyncContext);
}

export function useHasChatSync(): boolean {
  return useContext(ChatSyncActiveContext);
}

export function useChatSelfUserId(): string {
  return useContext(ChatSelfUserIdContext);
}

/**
 * Merges the server list into the cache instead of replacing it: a conversation upserted by an event
 * or a create while the request was in flight is not in the server snapshot and must not be dropped.
 */
export async function fetchConversations(
  transport: Transport,
  queryClient: QueryClient,
  epoch: number,
  signal?: AbortSignal
): Promise<Conversation[]> {
  const startSnapshot = queryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch));
  const fresh = await listConversations(transport, signal);
  return mergeServerConversations(
    startSnapshot,
    queryClient.getQueryData<Conversation[]>(chatKeys.conversations(epoch)),
    fresh
  );
}

export function useConversations(options?: { enabled?: boolean }) {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useQuery<Conversation[]>(
    {
      queryKey: chatKeys.conversations(epoch),
      queryFn: ({ signal }) => fetchConversations(transport, queryClient, epoch, signal),
      enabled: (options?.enabled ?? true) && canAccess('chat'),
    },
    queryClient
  );
}

export function useMessageLog(
  conversationId: string | null | undefined,
  options?: { enabled?: boolean }
) {
  const actions = useChatActions();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useQuery<MessageLog>(
    {
      queryKey: chatKeys.messages(epoch, conversationId ?? ''),
      // Load through the sync so initial loads share its per-conversation catch-up lock and a
      // message.created landing mid-load is caught up instead of dropped (decision 22).
      queryFn: () => actions.loadLatest(conversationId!),
      enabled: Boolean(conversationId) && (options?.enabled ?? true) && canAccess('chat'),
      refetchOnWindowFocus: false,
    },
    queryClient
  );
}

export function useMembers(
  conversationId: string | null | undefined,
  options?: { enabled?: boolean }
) {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useQuery<Member[]>(
    {
      queryKey: chatKeys.members(epoch, conversationId ?? ''),
      queryFn: ({ signal }) => listMembers(transport, conversationId!, signal),
      enabled: Boolean(conversationId) && (options?.enabled ?? true) && canAccess('chat'),
    },
    queryClient
  );
}

export interface CreateChannelInput {
  name: string;
  description?: string | null;
  memberIds?: string[] | null;
  isExternal?: boolean;
}

export function useCreateChannel() {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useMutation<Conversation, Error, CreateChannelInput>(
    {
      mutationFn: (input) => createConversation(transport, { kind: 'channel', ...input }),
      onSuccess: (conv) => {
        queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (prev) =>
          upsertConversation(prev, conv)
        );
      },
    },
    queryClient
  );
}

export type OpenDmInput = string | { userId: string; kind?: 'dm' | 'ext_dm' };

export function useOpenDm() {
  const chatTransport = useFeatureTransport('chat');
  const contactsTransport = useFeatureTransport('contacts');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const chatClient = useChatQueryClient();
  const dirClient = useDirectoryQueryClient();
  const canContacts = canAccess('contacts');
  const externalContactsQuery = useExternalContacts(
    { status: 'accepted' },
    { enabled: canContacts }
  );

  return useMutation<Conversation, Error, OpenDmInput>(
    {
      mutationFn: async (input) => {
        const userId = typeof input === 'string' ? input : input.userId;
        let kind = typeof input === 'string' ? undefined : input.kind;

        if (!kind) {
          let externals: ExternalContact[] | undefined =
            externalContactsQuery.data ??
            dirClient.getQueryData<ExternalContact[]>(dirKeys.externalContacts(epoch));
          if (!externals && canContacts) {
            try {
              externals = await dirClient.fetchQuery({
                queryKey: dirKeys.externalContacts(epoch),
                queryFn: ({ signal }) => listExternalContacts(contactsTransport, signal),
              });
            } catch {
              externals = [];
            }
          }
          const isAcceptedExternal = (externals ?? []).some(
            (c) => c.status === 'accepted' && c.contact?.userId === userId
          );
          kind = isAcceptedExternal ? 'ext_dm' : 'dm';
        }

        return createConversation(chatTransport, { kind, userId });
      },
      onSuccess: (conv) => {
        chatClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (prev) =>
          upsertConversation(prev, conv)
        );
      },
    },
    chatClient
  );
}

export interface AddMembersInput {
  conversationId: string;
  userIds: string[];
}

export function useAddMembers() {
  const transport = useFeatureTransport('chat');
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();

  return useMutation<Conversation, Error, AddMembersInput>(
    {
      mutationFn: ({ conversationId, userIds }) => addMembers(transport, conversationId, userIds),
      onSuccess: (conv, vars) => {
        queryClient.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (prev) =>
          upsertConversation(prev, conv)
        );
        void queryClient.invalidateQueries({
          queryKey: chatKeys.members(epoch, vars.conversationId),
        });
      },
      onError: (err) => refreshIfArchived(err, queryClient, epoch),
    },
    queryClient
  );
}

/**
 * Collects distinct member user ids across the caller's conversations (used for guest collaborator
 * visibility when the directory endpoint is hidden).
 */
export function useChatPeerIds(options?: { enabled?: boolean }): string[] {
  const transport = useFeatureTransport('chat');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const enabled = (options?.enabled ?? true) && canAccess('chat');

  const conversationsQuery = useConversations({ enabled });
  const conversations = conversationsQuery.data ?? [];

  const memberQueries = useQueries(
    {
      queries: conversations.map((c) => ({
        queryKey: chatKeys.members(epoch, c.id),
        queryFn: ({ signal }: { signal: AbortSignal }) => listMembers(transport, c.id, signal),
        enabled,
      })),
    },
    queryClient
  );

  const prevIdsRef = useRef<string[]>([]);
  return useMemo(() => {
    if (!enabled) {
      if (prevIdsRef.current.length === 0) return prevIdsRef.current;
      prevIdsRef.current = [];
      return prevIdsRef.current;
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const q of memberQueries) {
      if (!q.data) continue;
      for (const m of q.data) {
        if (seen.has(m.userId)) continue;
        seen.add(m.userId);
        ids.push(m.userId);
      }
    }
    const prev = prevIdsRef.current;
    if (prev.length === ids.length && prev.every((id, i) => id === ids[i])) {
      return prev;
    }
    prevIdsRef.current = ids;
    return ids;
  }, [enabled, memberQueries]);
}

export function useUploadAttachment() {
  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();
  const queryClient = useChatQueryClient();

  return useMutation<BlobResource, Error, UploadSource>(
    {
      mutationFn: (file) => uploadFile(transport, runtime.router.external('chat'), file),
    },
    queryClient
  );
}

const objectUrlRefCounts = new Map<string, number>();

/** Revokes every held object URL and forgets its counts; resetAllStores also runs this on persona switch, demo reset, logout and a 401, so no URL leaks into the next session. */
export function resetObjectUrlRefCounts(): void {
  for (const url of objectUrlRefCounts.keys()) URL.revokeObjectURL(url);
  objectUrlRefCounts.clear();
}

registerStoreReset(resetObjectUrlRefCounts);

export function useAttachmentDownload(
  conversationId: string | null | undefined,
  blobId: string | null | undefined,
  options?: { enabled?: boolean }
) {
  const transport = useFeatureTransport('chat');
  const runtime = useRuntime();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useChatQueryClient();
  const enabled = Boolean(conversationId && blobId) && (options?.enabled ?? true) && canAccess('chat');

  const queryKey = useMemo(
    () => ['chat', epoch, 'attachment', conversationId ?? '', blobId ?? ''] as const,
    [epoch, conversationId, blobId]
  );

  const query = useQuery<string>(
    {
      queryKey,
      queryFn: async () => {
        const { download } = await getAttachmentDownload(transport, conversationId!, blobId!);
        const blob = await fetchDownload(runtime.router.external('chat'), download.url);
        return URL.createObjectURL(blob);
      },
      enabled,
      staleTime: Infinity,
      gcTime: 0,
    },
    queryClient
  );

  const url = query.data;
  useEffect(() => {
    if (!url) return;
    objectUrlRefCounts.set(url, (objectUrlRefCounts.get(url) ?? 0) + 1);
    return () => {
      const next = (objectUrlRefCounts.get(url) ?? 1) - 1;
      if (next <= 0) {
        objectUrlRefCounts.delete(url);
        URL.revokeObjectURL(url);
        queryClient.removeQueries({ queryKey, exact: true });
      } else {
        objectUrlRefCounts.set(url, next);
      }
    };
  }, [url, queryClient, queryKey]);

  return query;
}
