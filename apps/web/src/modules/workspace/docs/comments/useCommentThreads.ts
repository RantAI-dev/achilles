// What the panel and the text share: who may comment, the threads and the chosen one.
import { useEffect, useMemo } from 'react';
import { useStore } from 'zustand';
import { useAccess } from '../../../../api/AccessProvider';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { threadRows, useThread, useThreadList } from '../../../../api/queries/useDocComments';
import type { DocSnapshot } from '../../../../lib/docSync/types';
import type { CommentsState, CommentsStore } from './commentsStore';

/** A viewer may not read comments, so nothing is shown and nothing asked. */
export function useCanComment(snapshot: DocSnapshot): boolean {
  const { canAccess } = useAccess();
  return canAccess('docs.comments') && (snapshot.role === 'commenter' || snapshot.role === 'editor');
}

export const useComments = (store: CommentsStore): CommentsState => useStore(store);

/** Every open thread, read page by page: the underlines and the order of the list need them all. */
export function useOpenThreads(assetId: string) {
  const query = useThreadList(assetId, 'open', true);
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [hasNextPage, isFetching, isError, fetchNextPage]);
  const threads = useMemo(() => threadRows(query.data), [query.data]);
  return { ...query, threads };
}

/** The chosen thread, from the lists read so far or by itself. */
export function useChosenThread(
  assetId: string,
  id: string | null,
  lists: readonly CommentThreadResponse[],
): CommentThreadResponse | null {
  const listed = lists.find((thread) => thread.id === id);
  const alone = useThread(assetId, id !== null && !listed ? id : null);
  return listed ?? (id !== null ? (alone.data ?? null) : null);
}
