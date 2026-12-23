// The keys of a table and the box a wide one scrolls in. Nothing here changes a document by itself:
// what `prosemirror-tables` repairs unasked is stopped by the editor's own filter.
import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { goToNextCell, isInTable } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { toast } from 'sonner';
import { TABLE_TOO_LARGE } from './limits';
import { addRowBelow, rowLimit, runChecked } from './tableActions';

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
// A cell keeps a width to read in, so many columns widen the table and do not squeeze it.
const BOX = 'max-w-full overflow-x-auto [&_td]:min-w-24 [&_th]:min-w-24';

const openers = new WeakMap<Editor, () => void>();

/** The menu at the table says how it is opened; the keys of the text call it. */
export function onOpenTableMenu(editor: Editor, open: () => void): () => void {
  openers.set(editor, open);
  return () => void openers.delete(editor);
}

function boxes(doc: Node): DecorationSet {
  const found: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'table') found.push(Decoration.node(pos, pos + node.nodeSize, { class: BOX }));
    return !node.isTextblock;
  });
  return DecorationSet.create(doc, found);
}

export function tablePlugin(editor: Editor): Plugin<DecorationSet> {
  // After Escape, Tab leaves the text, as everywhere else in it.
  let escaped = false;
  const plugin: Plugin<DecorationSet> = new Plugin<DecorationSet>({
    state: {
      init: (_, state) => boxes(state.doc),
      apply: (tr, set) => (tr.docChanged ? boxes(tr.doc) : set),
    },
    props: {
      decorations: (state) => plugin.getState(state),
      // Before the keys of the text, which give Tab outside a list to the browser.
      handleDOMEvents: {
        keydown(view, event) {
          const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
          const menu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
          if (menu && plain && editor.isEditable && isInTable(view.state) && openers.has(editor)) {
            event.preventDefault();
            openers.get(editor)!();
            return true;
          }
          if (event.key !== 'Tab') {
            if (!MODIFIERS.has(event.key)) escaped = event.key === 'Escape';
            return false;
          }
          const leave = escaped;
          escaped = false;
          if (leave || !plain || !editor.isEditable || !isInTable(view.state)) return false;
          if (goToNextCell(event.shiftKey ? -1 : 1)(view.state, view.dispatch)) {
            event.preventDefault();
            return true;
          }
          // Back from the first cell is the way out.
          if (event.shiftKey) return false;
          event.preventDefault();
          if (rowLimit(view.state)) toast.error(TABLE_TOO_LARGE);
          else if (runChecked(editor, addRowBelow)) goToNextCell(1)(view.state, view.dispatch);
          return true;
        },
        blur() {
          escaped = false;
          return false;
        },
      },
    },
  });
  return plugin;
}
