import { useInfiniteQuery, useQuery, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import {
  getCommentThread,
  getDocComment,
  listCommentThreads,
  listThreadComments,
  type CommentThreadPageResponse,
  type CommentThreadResponse,
  type DocCommentResponse,
} from '../clients/docComments';
import { isApiError } from '../errors';
import type { Transport } from '../http';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { docCommentKeys } from './docCommentKeys';
import { useWorkspaceQueryClient, workspaceReadRetry } from './workspaceKeys';

const PAGE_SIZE = 50;
/** Hints that arrive this close together lead to one read. */
const HINT_WAIT_MS = 1000;

export type ListStatus = 'open' | 'resolved';

/** Each thread once, over the pages read so far. */
export function threadRows(data: InfiniteData<CommentThreadPageResponse> | undefined): CommentThreadResponse[] {
  const rows = new Map(data?.pages.flatMap((page) => page.data).map((thread) => [thread.id, thread]));
  return [...rows.values()];
}

export function useThreadList(assetId: string, status: ListStatus, enabled: boolean) {
  const transport = useFeatureTransport('docs.comments');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useInfiniteQuery(
    {
      queryKey: docCommentKeys.list(epoch, assetId, status),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listCommentThreads(transport, assetId, { status, cursor: pageParam, limit: PAGE_SIZE }, signal),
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
export function useThread(assetId: string, threadId: string | null) {
  const transport = useFeatureTransport('docs.comments');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery(
    {
      queryKey: docCommentKeys.thread(epoch, assetId, threadId ?? ''),
      queryFn: ({ signal }) => getCommentThread(transport, assetId, threadId!, signal),
      enabled: threadId !== null,
      retry: workspaceReadRetry(queryClient),
      networkMode: 'always',
      refetchOnWindowFocus: false,
    },
    queryClient,
  );
}

/** A thread's comments, oldest first, the root included. */
export function useThreadComments(assetId: string, threadId: string, enabled: boolean) {
  const transport = useFeatureTransport('docs.comments');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const query = useInfiniteQuery(
    {
      queryKey: docCommentKeys.comments(epoch, assetId, threadId),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listThreadComments(transport, assetId, threadId, { cursor: pageParam, limit: PAGE_SIZE }, signal),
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

export interface CommentCache {
  /** Puts a thread the server answered with into the list it belongs to. */
  upsert(thread: CommentThreadResponse): void;
  remove(threadId: string): void;
  /** Reads one thread again. Null when it is gone. */
  refresh(threadId: string): Promise<CommentThreadResponse | null>;
  refreshAll(): void;
  /** The thread a comment is in, read now. Null when the comment or its thread is gone. */
  threadOf(commentId: string): Promise<CommentThreadResponse | null>;
}

export function commentCache(queryClient: QueryClient, transport: Transport, epoch: number, assetId: string): CommentCache {
  const lists = docCommentKeys.lists(epoch, assetId);
  const rewrite = (status: ListStatus, id: string, next: CommentThreadResponse | null) => {
    queryClient.setQueryData<InfiniteData<CommentThreadPageResponse>>(
      docCommentKeys.list(epoch, assetId, status),
      (data) => {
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
      },
    );
  };
  const place = (id: string, thread: CommentThreadResponse | null) => {
    for (const status of ['open', 'resolved'] as const) {
      rewrite(status, id, thread && thread.isResolved === (status === 'resolved') ? thread : null);
    }
    // A list read on its way may hold an older answer than this one.
    if (queryClient.isFetching({ queryKey: lists }) > 0) void queryClient.invalidateQueries({ queryKey: lists });
  };
  const upsert = (thread: CommentThreadResponse) => {
    queryClient.setQueryData(docCommentKeys.thread(epoch, assetId, thread.id), thread);
    place(thread.id, thread);
  };
  const remove = (threadId: string) => {
    queryClient.removeQueries({ queryKey: docCommentKeys.thread(epoch, assetId, threadId) });
    queryClient.removeQueries({ queryKey: docCommentKeys.comments(epoch, assetId, threadId) });
    place(threadId, null);
  };
  const refresh = async (threadId: string) => {
    try {
      const thread = await getCommentThread(transport, assetId, threadId);
      upsert(thread);
      await queryClient.invalidateQueries({ queryKey: docCommentKeys.comments(epoch, assetId, threadId) });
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
        const comment = await getDocComment(transport, assetId, commentId);
        return await refresh(comment.threadId);
      } catch (error) {
        if (!(isApiError(error) && error.status === 404)) throw error;
        return null;
      }
    },
    refreshAll() {
      void queryClient.invalidateQueries({ queryKey: docCommentKeys.all(epoch, assetId) });
    },
  };
}

export function useCommentCache(assetId: string): CommentCache {
  const transport = useFeatureTransport('docs.comments');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useMemo(() => commentCache(queryClient, transport, epoch, assetId), [queryClient, transport, epoch, assetId]);
}

/**
 * Keeps the threads current: a hint reads that thread again; a hint without a thread (the socket joined
 * again) and the window focus read everything again.
 */
export function useCommentHints(
  onHints: ((run: (threadId: string | null) => void) => () => void) | null,
  cache: CommentCache,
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
