// Which transactions may change the document. The binding writes every difference between the
// editor and the shared document on the next update, also a click's, so a change nobody made must
// never get into the editor.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap';

const latestRoot = new PluginKey<Transaction | null>('ownChanges');

/** The shared document shown in the editor, not a change made here. */
export const fromBinding = (tr: Transaction): boolean => tr.getMeta(ySyncPluginKey) !== undefined;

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
          if (!tr.docChanged || fromBinding(tr)) return true;
          if (!editor.isEditable) return false;
          // ProseMirror asks about an appended transaction before it writes the root on it. The
          // state asked with is then one the view does not have yet, and it remembers the root.
          const root = state === editor.view.state ? tr : latestRoot.getState(state);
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
