// Refuses, whole and before it is written, a change that takes a body past a limit of docs/slides.md.
import { Extension } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { writtenBytes } from '../../docs/editor/changeSize';
import { fromBinding, rootOf } from '../../docs/editor/ownChanges';

export const MAX_PARAGRAPHS = 1_000;
export const MAX_UNITS = 32_767;
export const MAX_TRANSACTION_BYTES = 512 * 1024;

/** As the server counts: the text, and one for each break, slide number and text without a letter. */
export const storedUnits = (body: Y.XmlFragment): number =>
  body
    .toArray()
    .flatMap((paragraph) => (paragraph instanceof Y.XmlElement ? paragraph.toArray() : []))
    .reduce((sum, child) => sum + (child instanceof Y.XmlText ? child.length || 1 : 1), 0);

/** The same without the texts that have no letter: this document does not show them. */
const units = (doc: Node): number => doc.content.size - 2 * doc.childCount;

/**
 * How many texts without a letter the binding may leave in the shared document: one for a paragraph
 * that loses all it held. It passes over the same nodes at both ends, but not over the last pair.
 */
function emptied(before: Node, after: Node): number {
  const most = Math.min(before.childCount, after.childCount);
  let start = 0;
  while (start < most && before.child(start) === after.child(start)) start += 1;
  let end = 0;
  while (start + end + 1 < most && before.child(before.childCount - 1 - end) === after.child(after.childCount - 1 - end)) end += 1;
  const count = (doc: Node, empty: boolean) =>
    doc.content.content.slice(start, doc.childCount - end).filter(({ childCount }) => (childCount === 0) === empty).length;
  return Math.min(count(before, false), count(after, true));
}

/** A body that is past a limit already, by two people at once, may still be edited but not grow. */
export function fitsBody(body: Y.XmlFragment, before: Node, after: Node): boolean {
  if (after.childCount > MAX_PARAGRAPHS && after.childCount > before.childCount) return false;
  const now = storedUnits(body);
  if (now + units(after) - units(before) + emptied(before, after) > Math.max(MAX_UNITS, now)) return false;
  return writtenBytes(before, after) <= MAX_TRANSACTION_BYTES;
}

export const bodyLimits = (body: Y.XmlFragment, onRefused: () => void) =>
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
            if (fitsBody(body, root && !fromBinding(root) ? root.before : state.doc, tr.doc)) return true;
            onRefused();
            return false;
          },
        }),
      ];
    },
  });
