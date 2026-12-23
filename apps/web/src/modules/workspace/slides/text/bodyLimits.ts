// Refuses, whole and before it is written, a change that takes a body past a limit of docs/slides.md.
import { Extension } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { writtenBytes } from '../../docs/editor/changeSize';
import { fromBinding, rootOf } from '../../docs/editor/ownChanges';

export const MAX_PARAGRAPHS = 1_000;
export const MAX_UNITS = 32_767;
export const MAX_TRANSACTION_BYTES = 512 * 1024;

const units = (doc: Node): number => {
  let found = 0;
  doc.forEach((paragraph) => paragraph.forEach((child) => void (found += child.text?.length ?? 0)));
  return found;
};

/** A body that is past a limit already, by two people at once, may still be edited but not grow. */
export function fitsBody(before: Node, after: Node): boolean {
  if (after.childCount > MAX_PARAGRAPHS && after.childCount > before.childCount) return false;
  if (after.content.size > MAX_UNITS && units(after) > Math.max(MAX_UNITS, units(before))) return false;
  return writtenBytes(before, after) <= MAX_TRANSACTION_BYTES;
}

export const bodyLimits = (onRefused: () => void) =>
  Extension.create({
    name: 'bodyLimits',
    addProseMirrorPlugins() {
      const { editor } = this;
      return [
        new Plugin({
          filterTransaction(tr, state) {
            if (!tr.docChanged || fromBinding(tr)) return true;
            // What a plugin appends is written together with what it was appended to.
            const root = rootOf(editor, tr, state);
            if (fitsBody(root && !fromBinding(root) ? root.before : state.doc, tr.doc)) return true;
            onRefused();
            return false;
          },
        }),
      ];
    },
  });
