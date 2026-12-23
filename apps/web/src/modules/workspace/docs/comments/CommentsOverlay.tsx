// What the comments put over the text: the underlines, and below the wide layout the chosen thread.
// It is on the screen whenever the editor is, so it also keeps the threads current.
import React, { useEffect, useRef } from 'react';
import { useCommentCache, useCommentHints } from '../../../../api/queries/useDocComments';
import type { DocPartProps } from '../editor/parts';
import { showMarks } from './commentMarks';
import { commentsStore } from './commentsStore';
import { ThreadSheet } from './ThreadSheet';
import { useCanComment, useComments, useOpenThreads } from './useCommentThreads';
import { usePlaces } from './usePlaces';

const Comments: React.FC<DocPartProps> = (props) => {
  const { assetId, session, editor, snapshot } = props;
  const store = commentsStore(session);
  const { selected } = useComments(store);
  const cache = useCommentCache(assetId);
  const { threads } = useOpenThreads(assetId);
  useCommentHints(session.onComments, cache, store.getState().markGone);

  // A restore brings another text under the same threads.
  const generation = useRef(snapshot.generation);
  useEffect(() => {
    if (generation.current === snapshot.generation) return;
    generation.current = snapshot.generation;
    cache.refreshAll();
  }, [cache, snapshot.generation]);

  const places = usePlaces(editor, threads, snapshot.generation);
  useEffect(() => {
    // New decorations would end a composition; its end judges the places again.
    if (editor.isDestroyed || editor.view.composing) return;
    const marks = threads.flatMap((thread) => {
      const range = places.get(thread.id);
      return range && !thread.isResolved ? [{ id: thread.id, ...range }] : [];
    });
    showMarks(editor.view, { marks, selected: selected?.id ?? null });
  }, [editor, threads, places, selected]);

  return <ThreadSheet {...props} threads={threads} />;
};

export const CommentsOverlay: React.FC<DocPartProps> = (props) => {
  const allowed = useCanComment(props.snapshot);
  const { editor } = props;
  // A role that was lowered takes the underlines with it.
  useEffect(() => {
    if (!allowed && !editor.isDestroyed) showMarks(editor.view, { marks: [], selected: null });
  }, [allowed, editor]);
  return allowed ? <Comments {...props} /> : null;
};
