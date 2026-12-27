// What the comments put over the text: the underlines, the button on a selection, the form of a new
// comment and, below the wide layout, the chosen thread.
// It is on the screen whenever the editor is, so it also keeps the threads current.
import React, { useEffect, useMemo, useRef } from 'react';
import { useCommentCache, useCommentHints } from '../../../../api/queries/useDocComments';
import { useMediaQuery } from '../../../../lib/useMediaQuery';
import type { DocPartProps } from '../editor/parts';
import { anchorSelection, findText } from './anchors';
import { onComposeKey, showMarks } from './commentMarks';
import { commentsStore, NEW_DRAFT } from './commentsStore';
import { Composer } from './Composer';
import { takeCommentRequest, useCommentRequest } from './openPlace';
import { SelectionBubble } from './SelectionBubble';
import { ThreadSheet } from './ThreadSheet';
import { useCanComment, useComments, useOpenThreads } from './useCommentThreads';
import { useOpenAtPlace } from './useOpenAtPlace';
import { usePlaces, useTextChanges } from './usePlaces';

const Comments: React.FC<DocPartProps> = (props) => {
  const { assetId, session, editor, snapshot } = props;
  const store = commentsStore(session);
  const { selected, composer, notice } = useComments(store);
  const wide = useMediaQuery('(min-width: 1024px)');
  const cache = useCommentCache(assetId);
  const { threads } = useOpenThreads(assetId);
  useCommentHints(session.onComments, cache, store.getState().markGone);

  useOpenAtPlace(props, store, cache);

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
    if (writing) marks.push({ id: NEW_DRAFT, ...writing });
    showMarks(editor.view, { marks, selected: writing ? NEW_DRAFT : (selected?.id ?? null) });
  }, [editor, threads, places, selected, writing]);

  return (
    <>
      {!composer && <SelectionBubble {...props} />}
      {composer && <Composer {...props} composer={composer} range={writing} />}
      <ThreadSheet {...props} threads={threads} />
      {/* The list shows it where there is one; a sheet with a thread shows its own. */}
      {!wide && notice && !selected && (
        <p
          role="alert"
          className="absolute inset-x-3 top-2 z-20 rounded-md border border-border bg-popover px-3 py-2 text-xs shadow-md"
        >
          {notice}{' '}
          <button type="button" className="underline" onClick={() => store.getState().say(null)}>
            Dismiss
          </button>
        </p>
      )}
    </>
  );
};

export const CommentsOverlay: React.FC<DocPartProps> = (props) => {
  const allowed = useCanComment(props.snapshot);
  const { editor, assetId } = props;
  const request = useCommentRequest((state) => state.request);
  const { role } = props.snapshot;
  // A viewer may not read the thread a notification names, so the request ends here.
  useEffect(() => {
    if (role === 'viewer') takeCommentRequest(assetId);
  }, [role, assetId, request]);
  // A role that was lowered takes the underlines with it.
  useEffect(() => {
    if (!allowed && !editor.isDestroyed) showMarks(editor.view, { marks: [], selected: null });
  }, [allowed, editor]);
  return allowed ? <Comments {...props} /> : null;
};
