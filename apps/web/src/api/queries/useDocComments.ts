import { useInfiniteQuery, useQuery, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import {
  docComments,
  slideComments,
  type CommentClient,
  type CommentThreadResponse,
  type DocCommentResponse,
  type ThreadPage,
} from '../clients/docComments';
import { isApiError } from '../errors';
import type { Transport } from '../http';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { commentKeys } from './docCommentKeys';
import { useWorkspaceQueryClient, workspaceReadRetry } from './workspaceKeys';

const PAGE_SIZE = 50;
/** Hints that arrive this close together lead to one read. */
const HINT_WAIT_MS = 1000;

export type ListStatus = 'open' | 'resolved';

/** What the lists and the cache read of a thread, of either family. */
interface ThreadRef {
  id: string;
  isResolved: boolean;
}

/** Each thread once, over the pages read so far. */
export function threadRows<Thread extends ThreadRef>(data: InfiniteData<ThreadPage<Thread>> | undefined): Thread[] {
  const rows = new Map(data?.pages.flatMap((page) => page.data).map((thread) => [thread.id, thread]));
  return [...rows.values()];
}

export interface CommentCache<Thread = CommentThreadResponse> {
  /** Puts a thread the server answered with into the list it belongs to. */
  upsert(thread: Thread): void;
  remove(threadId: string): void;
  /** Reads one thread again. Null when it is gone. */
  refresh(threadId: string): Promise<Thread | null>;
  refreshAll(): void;
  /** The thread a comment is in, read now. Null when the comment or its thread is gone. */
  threadOf(commentId: string): Promise<Thread | null>;
}

function commentCache<Thread extends ThreadRef, NewThread>(
  client: CommentClient<Thread, NewThread>,
  queryClient: QueryClient,
  transport: Transport,
  epoch: number,
  assetId: string,
): CommentCache<Thread> {
  const keys = commentKeys[client.family];
  const lists = keys.lists(epoch, assetId);
  const rewrite = (status: ListStatus, id: string, next: Thread | null) => {
    queryClient.setQueryData<InfiniteData<ThreadPage<Thread>>>(keys.list(epoch, assetId, status), (data) => {
      if (!data) return data;
      const known = data.pages.some((page) => page.data.some((thread) => thread.id === id));
      const pages = data.pages.map((page, index) => ({
        ...page,
        data: [
          ...(next && !known && index === 0 ? [next] : []),
          ...page.data.flatMap((thread) => (thread.id !== id ? [thread] : next ? [next] : [])),
        ],
      }));
      return { ...data, pages };
    });
  };
  const place = (id: string, thread: Thread | null) => {
    for (const status of ['open', 'resolved'] as const) {
      rewrite(status, id, thread && thread.isResolved === (status === 'resolved') ? thread : null);
    }
    // A list read on its way may hold an older answer than this one.
    if (queryClient.isFetching({ queryKey: lists }) > 0) void queryClient.invalidateQueries({ queryKey: lists });
  };
  const upsert = (thread: Thread) => {
    queryClient.setQueryData(keys.thread(epoch, assetId, thread.id), thread);
    place(thread.id, thread);
  };
  const remove = (threadId: string) => {
    queryClient.removeQueries({ queryKey: keys.thread(epoch, assetId, threadId) });
    queryClient.removeQueries({ queryKey: keys.comments(epoch, assetId, threadId) });
    place(threadId, null);
  };
  const refresh = async (threadId: string) => {
    try {
      const thread = await client.getThread(transport, assetId, threadId);
      upsert(thread);
      await queryClient.invalidateQueries({ queryKey: keys.comments(epoch, assetId, threadId) });
      return thread;
    } catch (error) {
      if (!(isApiError(error) && error.status === 404)) throw error;
      remove(threadId);
      return null;
    }
  };
  return {
    upsert,
    remove,
    refresh,
    async threadOf(commentId) {
      try {
        const comment = await client.getComment(transport, assetId, commentId);
        return await refresh(comment.threadId);
      } catch (error) {
        if (!(isApiError(error) && error.status === 404)) throw error;
        return null;
      }
    },
    refreshAll() {
      void queryClient.invalidateQueries({ queryKey: keys.all(epoch, assetId) });
    },
  };
}

/** The thread reads of one family: its routes, its capability, its query keys. */
function threadHooks<Thread extends ThreadRef, NewThread>(client: CommentClient<Thread, NewThread>) {
  const feature = `${client.family}.comments` as const;
  const keys = commentKeys[client.family];

  function useThreadList(assetId: string, status: ListStatus, enabled: boolean) {
    const transport = useFeatureTransport(feature);
    const epoch = useSessionEpoch();
    const queryClient = useWorkspaceQueryClient();
    return useInfiniteQuery(
      {
        queryKey: keys.list(epoch, assetId, status),
        initialPageParam: null as string | null,
        queryFn: ({ pageParam, signal }) =>
          client.listThreads(transport, assetId, { status, cursor: pageParam, limit: PAGE_SIZE }, signal),
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        enabled,
        retry: workspaceReadRetry(queryClient),
        networkMode: 'always',
        // The hints and the window focus read it again (`useCommentHints`).
        refetchOnWindowFocus: false,
      },
      queryClient,
    );
  }

  /** One thread, for a chosen one that no list page read so far holds. */
  function useThread(assetId: string, threadId: string | null) {
    const transport = useFeatureTransport(feature);
    const epoch = useSessionEpoch();
    const queryClient = useWorkspaceQueryClient();
    return useQuery(
      {
        queryKey: keys.thread(epoch, assetId, threadId ?? ''),
        queryFn: ({ signal }) => client.getThread(transport, assetId, threadId!, signal),
        enabled: threadId !== null,
        retry: workspaceReadRetry(queryClient),
        networkMode: 'always',
        refetchOnWindowFocus: false,
      },
      queryClient,
    );
  }

  /** A thread's comments, oldest first, the root included. */
  function useThreadComments(assetId: string, threadId: string, enabled: boolean) {
    const transport = useFeatureTransport(feature);
    const epoch = useSessionEpoch();
    const queryClient = useWorkspaceQueryClient();
    const query = useInfiniteQuery(
      {
        queryKey: keys.comments(epoch, assetId, threadId),
        initialPageParam: null as string | null,
        queryFn: ({ pageParam, signal }) =>
          client.listComments(transport, assetId, threadId, { cursor: pageParam, limit: PAGE_SIZE }, signal),
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        enabled,
        retry: workspaceReadRetry(queryClient),
        networkMode: 'always',
        refetchOnWindowFocus: false,
      },
      queryClient,
    );
    const comments: DocCommentResponse[] = query.data?.pages.flatMap((page) => page.data) ?? [];
    return { ...query, comments };
  }

  function useCommentCache(assetId: string): CommentCache<Thread> {
    const transport = useFeatureTransport(feature);
    const epoch = useSessionEpoch();
    const queryClient = useWorkspaceQueryClient();
    return useMemo(
      () => commentCache(client, queryClient, transport, epoch, assetId),
      [queryClient, transport, epoch, assetId],
    );
  }

  return { useThreadList, useThread, useThreadComments, useCommentCache };
}

export const { useThreadList, useThread, useThreadComments, useCommentCache } = threadHooks(docComments);
/** The same hooks for the threads of a deck. */
export const slideThreadHooks = threadHooks(slideComments);

/**
 * Keeps the threads current: a hint reads that thread again; a hint without a thread (the socket joined
 * again) and the window focus read everything again.
 */
export function useCommentHints(
  onHints: ((run: (threadId: string | null) => void) => () => void) | null,
  cache: Pick<CommentCache<unknown>, 'refresh' | 'refreshAll'>,
  onGone: (threadId: string) => void,
) {
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    if (!onHints) return;
    const waiting = new Map<string | null, ReturnType<typeof setTimeout>>();
    const read = (threadId: string | null) => {
      if (waiting.has(threadId)) return;
      waiting.set(
        threadId,
        setTimeout(() => {
          waiting.delete(threadId);
          if (threadId === null) return cache.refreshAll();
          cache.refresh(threadId).then(
            (thread) => !thread && gone.current(threadId),
            // The next hint or focus reads it again.
            () => {},
          );
        }, HINT_WAIT_MS),
      );
    };
    const unsubscribe = onHints(read);
    const onFocus = () => read(null);
    window.addEventListener('focus', onFocus);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', onFocus);
      for (const timer of waiting.values()) clearTimeout(timer);
    };
  }, [onHints, cache]);
}
