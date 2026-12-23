// Between the positions of one editor and those of the shared document, which all clients share.
import { TextSelection, type EditorState } from '@tiptap/pm/state';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { CaretCursor } from './cursorState';

/** The editor's tie to the shared document; null while positions cannot be told in it. */
function bound(state: EditorState) {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding || sync.binding.invalidContentError !== null || sync.binding.mapping.size === 0) return null;
  return { doc: sync.doc as Y.Doc, type: sync.type as Y.XmlFragment, mapping: sync.binding.mapping };
}

/** The selection of this editor, as every client can find it again. */
export function cursorAt(state: EditorState): CaretCursor | null {
  const shared = bound(state);
  if (!shared) return null;
  const { anchor, head } = state.selection;
  try {
    return {
      anchor: absolutePositionToRelativePosition(anchor, shared.type, shared.mapping),
      head: absolutePositionToRelativePosition(head, shared.type, shared.mapping),
    };
  } catch {
    return null;
  }
}

/** The nearest place inside a line of text: a caret between two blocks would take room. */
function inText(state: EditorState, pos: number): number | null {
  const at = state.doc.resolve(pos);
  if (at.parent.inlineContent) return pos;
  return (TextSelection.findFrom(at, -1, true) ?? TextSelection.findFrom(at, 1, true))?.from ?? null;
}

/** Where another person's cursor is in this editor, or null. */
export function placeOf(state: EditorState, cursor: CaretCursor): { anchor: number; head: number } | null {
  const shared = bound(state);
  if (!shared) return null;
  // A body inside another shared type has no name.
  const root = shared.type._item === null ? Y.findRootTypeKey(shared.type) : null;
  const find = (position: Y.RelativePosition): number | null => {
    // Yjs would create the root type a strange name asks for.
    if (position.tname !== null && position.tname !== root) return null;
    try {
      const pos = relativePositionToAbsolutePosition(shared.doc, shared.type, position, shared.mapping);
      return pos === null || pos < 0 || pos > state.doc.content.size ? null : inText(state, pos);
    } catch {
      return null;
    }
  };
  const anchor = find(cursor.anchor);
  const head = find(cursor.head);
  return anchor === null || head === null ? null : { anchor, head };
}
