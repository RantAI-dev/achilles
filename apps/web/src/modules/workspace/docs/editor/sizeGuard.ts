// Keeps what this editor writes within what can be sent. A change is measured before the binding
// writes it, and one that is too large, or that breaks a limit of the document, is not made at all.
import { Extension } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { MAX_UPDATE_BYTES, writtenBytes } from './changeSize';
import { breaksLimit, countAhead } from './docLimits';
import { fromBinding, rootOf } from './ownChanges';
import { deleteInSteps } from './splitDeletion';

/** Whether the change from `before` to `after` can be made. */
export const fits = (before: Node, after: Node): boolean =>
  writtenBytes(before, after) <= MAX_UPDATE_BYTES && !breaksLimit(before, after);

export const sizeGuard = ({ onRefused }: { onRefused?: () => void }) =>
  Extension.create({
    name: 'sizeGuard',

    addProseMirrorPlugins() {
      const { editor } = this;
      return [
        new Plugin({
          state: {
            // Counts the loaded document now, not at the first change that needs it.
            init: (_, state) => countAhead(state.doc),
            apply: () => undefined,
          },
          filterTransaction(tr, state) {
            if (!tr.docChanged || fromBinding(tr)) return true;
            // What a plugin appends is written together with what it was appended to.
            const root = rootOf(editor, tr, state);
            const appended = !!root && root !== tr && !fromBinding(root);
            const before = appended ? root.before : state.doc;
            // It cannot be cut into steps as a change of its own can, so a large deletion is refused.
            if (fits(before, tr.doc) && (!appended || writtenBytes(tr.doc, before) <= MAX_UPDATE_BYTES)) return true;
            onRefused?.();
            return false;
          },
        }),
      ];
    },

    // A large deletion writes little, but its undo writes it all again.
    dispatchTransaction({ transaction, next }) {
      const { before, doc } = transaction;
      const tooMuch =
        transaction.docChanged &&
        !fromBinding(transaction) &&
        this.editor.isEditable &&
        writtenBytes(doc, before) > MAX_UPDATE_BYTES &&
        fits(before, doc);
      if (!tooMuch) next(transaction);
      else if (!deleteInSteps(this.editor, transaction, next)) onRefused?.();
    },
  });
