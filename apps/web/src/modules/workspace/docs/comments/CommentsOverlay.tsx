// What the comments put over the text: the underlines, the button on a selection, the form of a new
// comment and, below the wide layout, the chosen thread.
// It is on the screen whenever the editor is, so it also keeps the threads current.
import React, { useEffect, useMemo, useRef } from 'react';
import { useCommentCache, useCommentHints } from '../../../../api/queries/useDocComments';
import type { DocPartProps } from '../editor/parts';
import { anchorSelection, findText } from './anchors';
import { onComposeKey, showMarks } from './commentMarks';
import { commentsStore } from './commentsStore';
import { Composer } from './Composer';
import { SelectionBubble } from './SelectionBubble';
import { ThreadSheet } from './ThreadSheet';
import { useCanComment, useComments, useOpenThreads } from './useCommentThreads';
import { usePlaces, useTextChanges } from './usePlaces';

const Comments: React.FC<DocPartProps> = (props) => {
  const { assetId, session, editor, snapshot } = props;
  const store = commentsStore(session);
  const { selected, composer } = useComments(store);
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

  const now = snapshot.generation;
  useEffect(
    () =>
      onComposeKey(store, () => {
        const draft = now === null ? null : anchorSelection(editor.state, now);
        if (draft) store.getState().compose(draft);
      }),
    [store, editor, now],
  );

  const places = usePlaces(editor, threads, now);
  const changes = useTextChanges(editor);
  // The text of the comment being written, judged in the document of now.
  const writing = useMemo(
    () => (composer && now !== null && !editor.isDestroyed ? findText(editor.state, composer, now) : null),
    [editor, composer, now, editor.state.doc, changes],
  );
  useEffect(() => {
    // New decorations would end a composition; its end judges the places again.
    if (editor.isDestroyed || editor.view.composing) return;
    const marks = threads.flatMap((thread) => {
      const range = places.get(thread.id);
      return range && !thread.isResolved ? [{ id: thread.id, ...range }] : [];
    });
    if (writing) marks.push({ id: 'new', ...writing });
    showMarks(editor.view, { marks, selected: writing ? 'new' : (selected?.id ?? null) });
  }, [editor, threads, places, selected, writing]);

  return (
    <>
      {!composer && <SelectionBubble {...props} />}
      {composer && <Composer {...props} composer={composer} range={writing} />}
      <ThreadSheet {...props} threads={threads} />
    </>
  );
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
