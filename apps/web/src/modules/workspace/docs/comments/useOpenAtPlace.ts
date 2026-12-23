// Opens the thread a notification named and brings its text into view.
import { useEffect } from 'react';
import type { CommentCache } from '../../../../api/queries/useDocComments';
import type { DocPartProps } from '../editor/parts';
import { findText } from './anchors';
import { scrollToText } from './commentMarks';
import type { CommentsStore } from './commentsStore';
import { takeCommentRequest, useCommentRequest } from './openPlace';

export function useOpenAtPlace(props: DocPartProps, store: CommentsStore, cache: CommentCache): void {
  const { assetId, session, editor } = props;
  const request = useCommentRequest((state) => state.request);
  useEffect(() => {
    const commentId = takeCommentRequest(assetId);
    if (!commentId) return;
    store.getState().say(null);
    cache.threadOf(commentId).then(
      (thread) => {
        const state = store.getState();
        if (!thread) {
          state.select(null);
          return state.say('This comment was deleted.');
        }
        state.setTab(thread.isResolved ? 'resolved' : 'open');
        state.select(thread.id, 'place');
        // After the frame that draws the list and the underline.
        requestAnimationFrame(() => {
          const { generation } = session.getSnapshot();
          if (editor.isDestroyed || generation === null) return;
          const range = findText(editor.state, thread, generation);
          if (range) scrollToText(editor, thread.id, range);
        });
      },
      () => store.getState().say('The comment could not be opened.'),
    );
  }, [request, assetId, session, editor, store, cache]);
}
