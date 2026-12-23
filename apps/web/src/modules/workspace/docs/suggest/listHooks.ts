// What the component of a list needs from the editor.
import type { Editor } from '@tiptap/core';
import { useEffect, useLayoutEffect, useState } from 'react';
import type { Suggest, Suggestion } from './suggest';

/** What the plugin says is being typed, kept while it stays the same. */
export function useSuggestion(editor: Editor, suggest: Suggest): Suggestion | null {
  const [value, setValue] = useState<Suggestion | null>(null);
  useEffect(() => {
    const read = () => {
      const next = suggest.openIn(editor);
      setValue((now) =>
        now && next && now.from === next.from && now.to === next.to && now.query === next.query ? now : next,
      );
    };
    editor.on('transaction', read);
    read();
    return () => void editor.off('transaction', read);
  }, [editor, suggest]);
  return value;
}

/** Which row is marked; a new query starts from the first. */
export function useMarked(query: string | null, count: number) {
  const [marked, setMarked] = useState(0);
  useEffect(() => setMarked(0), [query]);
  return { marked: Math.min(marked, Math.max(0, count - 1)), setMarked };
}

export const optionId = (listId: string, index: number) => `${listId}-${index}`;

/** Not before the list has its place: scrolled to where it waits for one, the text would jump. */
export function useShowOption(listId: string, marked: number, placed: boolean) {
  useEffect(() => {
    if (placed) document.getElementById(optionId(listId, marked))?.scrollIntoView?.({ block: 'nearest' });
  }, [listId, marked, placed]);
}

/** The focus stays in the text, so the text names the list and its marked row. */
export function useNamedOnText(editor: Editor, open: boolean, listId: string, marked: number, rows: unknown) {
  useLayoutEffect(() => {
    if (!open || editor.isDestroyed) return;
    const { dom } = editor.view;
    dom.setAttribute('aria-controls', listId);
    if (document.getElementById(optionId(listId, marked))) {
      dom.setAttribute('aria-activedescendant', optionId(listId, marked));
    }
    return () => {
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    };
  }, [editor, open, listId, marked, rows]);
}
