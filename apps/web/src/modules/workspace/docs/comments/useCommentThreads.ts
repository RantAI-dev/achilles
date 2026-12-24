// What the panel and the text share: who may comment, the threads and the chosen one.
import { useEffect, useMemo } from 'react';
import { useStore } from 'zustand';
import type { Access } from '../../../../api/access';
import { useAccess } from '../../../../api/AccessProvider';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { threadRows, useThread, useThreadList } from '../../../../api/queries/useDocComments';
import type { DocSnapshot } from '../../../../lib/docSync/types';
import type { CommentsState, CommentsStore } from './commentsStore';

/** A viewer may not read comments, so nothing is shown and nothing asked. */
export const canComment = (snapshot: DocSnapshot, canAccess: Access['canAccess']): boolean =>
  canAccess('docs.comments') && (snapshot.role === 'commenter' || snapshot.role === 'editor');

export const useCanComment = (snapshot: DocSnapshot): boolean => canComment(snapshot, useAccess().canAccess);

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
  gone: ReadonlySet<string>,
): CommentThreadResponse | null {
  const listed = lists.find((thread) => thread.id === id);
  const alone = useThread(assetId, id !== null && !listed && !gone.has(id) ? id : null);
  return listed ?? (id !== null ? (alone.data ?? null) : null);
}

/** Deleted threads that still hold a reply somebody typed. */
export function deletedWithReply<Thread extends { id: string }>({
  drafts,
  gone,
}: Pick<CommentsState<Thread, unknown>, 'drafts' | 'gone'>): Thread[] {
  return Object.values(drafts).flatMap(({ thread, text }) => (thread && text && gone.has(thread.id) ? [thread] : []));
}
