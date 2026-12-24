// Opens the thread a notification named, at its slide and object.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { SlideThreadResponse } from '../../../../api/clients/docComments';
import { slideThreadHooks } from '../../../../api/queries/useDocComments';
import type { DocSession } from '../../../../lib/docSync/types';
import { takeCommentRequest, useCommentRequest } from '../../docs/comments/openPlace';
import type { DeckComments } from './useDeckComments';

interface Screen {
  session: DocSession;
  comments: DeckComments;
  goTo: (thread: SlideThreadResponse) => void;
  openPanel: () => void;
}

export function useOpenAtRequest(screen: Screen): void {
  const { session, comments } = screen;
  const { assetId } = session;
  const { allowed, store } = comments;
  const role = useSyncExternalStore(session.subscribe, () => session.getSnapshot().role);
  const cache = slideThreadHooks.useCommentCache(assetId);
  const request = useCommentRequest((state) => state.request);
  const latest = useRef(screen);
  latest.current = screen;
  useEffect(() => {
    // Not before the server has said what this person may do.
    if (role === null) return;
    const commentId = takeCommentRequest(assetId);
    // A viewer may not read the thread it names, so the request ends here.
    if (!commentId || !allowed) return;
    store.getState().say(null);
    cache.threadOf(commentId).then(
      (thread) => {
        const state = store.getState();
        if (thread) {
          state.setTab(thread.isResolved ? 'resolved' : 'open');
          state.select(thread.id, 'place');
          latest.current.goTo(thread);
        } else {
          state.select(null);
          state.say('This comment was deleted.');
        }
        latest.current.openPanel();
      },
      () => {
        store.getState().say('The comment could not be opened.');
        latest.current.openPanel();
      },
    );
  }, [request, role, allowed, assetId, store, cache]);
}
