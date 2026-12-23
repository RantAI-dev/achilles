// Which transactions may change the document. The binding writes every difference between the
// editor and the shared document on the next update, also a click's, so a change nobody made must
// never get into the editor.
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { fixTablesKey } from '@tiptap/pm/tables';
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap';

const latestRoot = new PluginKey<Transaction | null>('ownChanges');

/** The shared document shown in the editor, not a change made here. */
export const fromBinding = (tr: Transaction): boolean => tr.getMeta(ySyncPluginKey) !== undefined;

/**
 * The transaction that `tr` is written together with: itself, or the one it was appended to. ProseMirror
 * asks about an appended transaction before it writes the root on it. The state asked with is then one
 * the view does not have yet, and it remembers the root.
 */
export const rootOf = (editor: Editor, tr: Transaction, state: EditorState): Transaction | null | undefined =>
  state === editor.view.state ? tr : latestRoot.getState(state);

export const OwnChanges = Extension.create({
  name: 'ownChanges',

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin<Transaction | null>({
        key: latestRoot,
        state: {
          init: () => null,
          apply: (tr) => tr.getMeta('appendedTransaction') ?? tr,
        },
        filterTransaction(tr, state) {
          // The table library repairs a table behind any change, this person's typing too, and would
          // shrink or fill what somebody else made. A command that needs an even table makes it so.
          if (tr.getMeta(fixTablesKey)) return false;
          if (!tr.docChanged || fromBinding(tr)) return true;
          if (!editor.isEditable) return false;
          const root = rootOf(editor, tr, state);
          return root === tr || (!!root && root.docChanged && !fromBinding(root));
        },
        // Undo writes to the shared document directly, past the filter above.
        view: (view) => {
          const manager = yUndoPluginKey.getState(view.state)?.undoManager;
          if (manager) {
            const { undo, redo } = manager;
            const may = () => editor.isEditable && !editor.isDestroyed;
            manager.undo = () => (may() ? undo.call(manager) : null);
            manager.redo = () => (may() ? redo.call(manager) : null);
          }
          return {};
        },
      }),
    ];
  },
});
