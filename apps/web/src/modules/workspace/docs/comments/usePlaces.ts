// Where the text of each thread is in the document of now.
import type { Editor } from '@tiptap/core';
import { useEffect, useMemo, useReducer } from 'react';
import type { CommentThreadResponse } from '../../../../api/clients/docComments';
import { findText, type TextRange } from './anchors';

export type Places = ReadonlyMap<string, TextRange | null>;

/** Renders again when the text changed, once per frame. */
export function useTextChanges(editor: Editor): number {
  const [version, changed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    let frame: number | null = null;
    const soon = () => {
      frame ??= requestAnimationFrame(() => {
        frame = null;
        changed();
      });
    };
    const dom = editor.view.dom;
    editor.on('update', soon);
    // What was held back while a composition ran is judged when it ends.
    dom.addEventListener('compositionend', soon);
    // The text may have changed between the first render and here.
    soon();
    return () => {
      editor.off('update', soon);
      dom.removeEventListener('compositionend', soon);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [editor]);
  return version;
}

/** Renders again when the selection or the text changed. */
export function useSelectionChanges(editor: Editor): number {
  const [version, changed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    editor.on('selectionUpdate', changed);
    editor.on('update', changed);
    return () => {
      editor.off('selectionUpdate', changed);
      editor.off('update', changed);
    };
  }, [editor]);
  return version;
}

export function usePlaces(editor: Editor, threads: readonly CommentThreadResponse[], generation: number | null): Places {
  const version = useTextChanges(editor);
  const doc = editor.state.doc;
  return useMemo(
    () =>
      new Map(
        threads.map((thread) => [
          thread.id,
          generation === null || editor.isDestroyed ? null : findText(editor.state, thread, generation),
        ]),
      ),
    // `doc` and `version` say that the text changed.
    [editor, threads, generation, doc, version],
  );
}

/** Threads in the order of their text, the ones without text last, oldest first. */
export function inTextOrder(threads: readonly CommentThreadResponse[], places: Places): CommentThreadResponse[] {
  const at = (thread: CommentThreadResponse) => places.get(thread.id)?.from ?? Number.MAX_SAFE_INTEGER;
  return [...threads].sort((a, b) => at(a) - at(b) || a.createdAt.localeCompare(b.createdAt));
}
