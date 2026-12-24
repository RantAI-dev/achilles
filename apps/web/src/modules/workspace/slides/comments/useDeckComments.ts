// What the screen of a deck knows of its comments, whether or not the panel is open.
import { useSyncExternalStore } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import { slideThreadHooks, useCommentHints } from '../../../../api/queries/useDocComments';
import type { DocSession } from '../../../../lib/docSync/types';
import { canCommentDeck, slideCommentsStore, useOpenSlideThreads } from './slideThreads';

export function useDeckComments(session: DocSession) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const allowed = canCommentDeck(snapshot, useAccess().canAccess);
  const store = slideCommentsStore(session);
  const cache = slideThreadHooks.useCommentCache(session.assetId);
  const open = useOpenSlideThreads(session.assetId, allowed);
  useCommentHints(allowed ? session.onComments : null, cache, store.getState().markGone);
  return { allowed, store, open };
}

export type DeckComments = ReturnType<typeof useDeckComments>;
