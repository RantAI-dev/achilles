// The comments of one deck: who may have them, the routes, and the store that outlives the screen.
import { useEffect, useMemo } from 'react';
import type { Access } from '../../../../api/access';
import type { SlideThreadResponse } from '../../../../api/clients/docComments';
import { useSlideCommentWrites } from '../../../../api/queries/useDocCommentWrites';
import { slideThreadHooks, threadRows } from '../../../../api/queries/useDocComments';
import type { DocSession, DocSnapshot } from '../../../../lib/docSync/types';
import { createCommentsStore, type CommentsStore } from '../../docs/comments/commentsStore';
import type { CardFamily } from '../../docs/comments/ThreadCard';
import type { SlideAnchor } from './places';

export type SlideCommentsStore = CommentsStore<SlideThreadResponse, SlideAnchor>;

export const SLIDE_CARDS: CardFamily<SlideThreadResponse> = {
  family: 'slides',
  useCommentCache: slideThreadHooks.useCommentCache,
  useThreadComments: slideThreadHooks.useThreadComments,
  useCommentWrites: useSlideCommentWrites,
};

/** A viewer may not read comments, so nothing is shown and nothing asked. */
export const canCommentDeck = (snapshot: DocSnapshot, canAccess: Access['canAccess']): boolean =>
  canAccess('slides.comments') && (snapshot.role === 'commenter' || snapshot.role === 'editor');

const stores = new WeakMap<DocSession, SlideCommentsStore>();

export function slideCommentsStore(session: DocSession): SlideCommentsStore {
  let store = stores.get(session);
  if (!store) {
    store = createCommentsStore('deck');
    stores.set(session, store);
  }
  return store;
}

/** Every open thread, read page by page: the marks and the order of the list need them all. */
export function useOpenSlideThreads(assetId: string, enabled: boolean) {
  const query = slideThreadHooks.useThreadList(assetId, 'open', enabled);
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [enabled, hasNextPage, isFetching, isError, fetchNextPage]);
  const threads = useMemo(() => threadRows(query.data), [query.data]);
  return { ...query, threads };
}
