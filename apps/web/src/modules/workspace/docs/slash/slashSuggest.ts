// Where the `/` menu opens.
import type { Editor } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { createSuggest, type Suggestion } from '../suggest/suggest';
import { slashAt } from './slashAt';

function typedAt(state: EditorState, editor: Editor): Suggestion | null {
  const { $from, empty } = state.selection;
  if (!editor.isEditable || !empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  // A line break ends a word as a space does; a mention or an image does not.
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, (node) =>
    node.type.name === 'hardBreak' ? '\n' : '\ufffc',
  );
  const typed = slashAt(before);
  if (!typed) return null;
  const from = $from.start() + typed.start;
  const barred = [...$from.marks()];
  state.doc.nodesBetween(from, $from.pos, (node) => void barred.push(...node.marks));
  if (barred.some((mark) => mark.type.spec.code || mark.type.name === 'link')) return null;
  return { from, to: $from.pos, query: typed.query };
}

export const slashSuggest = createSuggest({
  name: 'docSlash',
  find: typedAt,
  // Typing the `/` opens the menu; typing beside one that was there does not.
  opens: (tr, found) =>
    tr.mapping.maps.some((map) => {
      let typed = false;
      map.forEach((_from, _to, start, end) => {
        typed ||= start <= found.from && found.from < end;
      });
      return typed;
    }),
});
