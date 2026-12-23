// Deletes a lot in several steps, so that the undo of each can be sent. Whole blocks go first, from
// the end; the rest, and whatever takes their place, is the last step.
import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';
import { Transform, type Step } from '@tiptap/pm/transform';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { bytesOf, MAX_UPDATE_BYTES, writtenBytes } from './changeSize';

/** Room for one step's blocks, with what is counted on top of them. */
const STEP_BYTES = MAX_UPDATE_BYTES - 1024;

interface Range {
  from: number;
  to: number;
}

/** The blocks of `doc` that are wholly inside the range, gathered into stretches that fit a step. */
function stretches(doc: Node, from: number, to: number): Range[] {
  const found: (Range & { parent: Node | null; bytes: number })[] = [];
  doc.nodesBetween(from, to, (node, pos, parent) => {
    const end = pos + node.nodeSize;
    if (node.isInline) return false;
    if (pos < from || end > to) return true;
    const bytes = bytesOf(node.toJSON()) + 1;
    if (bytes > STEP_BYTES) return true;
    const last = found.at(-1);
    if (last && last.parent === parent && last.to === pos && last.bytes + bytes <= STEP_BYTES) {
      last.to = end;
      last.bytes += bytes;
    } else found.push({ from: pos, to: end, parent, bytes });
    return false;
  });
  return found;
}

/** The steps that delete enough of `before` for the change to `after` to fit, or null if none do. */
function deletions(before: Node, after: Node): Step[][] | null {
  const from = before.content.findDiffStart(after.content);
  if (from === null) return null;
  const to = Math.max(from, before.content.findDiffEnd(after.content)!.a);
  const transform = new Transform(before);
  const steps: Step[][] = [];
  for (const range of stretches(before, from, to).reverse()) {
    if (writtenBytes(after, transform.doc) <= MAX_UPDATE_BYTES) break;
    const done = transform.steps.length;
    transform.delete(range.from, range.to);
    steps.push(transform.steps.slice(done));
  }
  return writtenBytes(after, transform.doc) <= MAX_UPDATE_BYTES ? steps : null;
}

/**
 * Makes the change of `transaction` in steps through `next`, each its own undo step. False, with
 * nothing done, when it cannot be cut small enough.
 */
export function deleteInSteps(editor: Editor, transaction: Transaction, next: (tr: Transaction) => void): boolean {
  const target = transaction.doc;
  const steps = deletions(transaction.before, target);
  if (!steps) return false;
  const undo = yUndoPluginKey.getState(editor.state)?.undoManager;
  for (const group of steps) {
    undo?.stopCapturing();
    const tr = editor.state.tr;
    for (const step of group) tr.step(step);
    next(tr);
  }
  undo?.stopCapturing();
  const { doc, tr } = editor.state;
  const from = doc.content.findDiffStart(target.content);
  if (from !== null) {
    let { a, b } = doc.content.findDiffEnd(target.content)!;
    const overlap = from - Math.min(a, b);
    if (overlap > 0) {
      a += overlap;
      b += overlap;
    }
    tr.replace(from, a, target.slice(from, b));
  }
  // The caret goes where the one change would have left it.
  if (tr.doc.eq(target)) tr.setSelection(Selection.fromJSON(tr.doc, transaction.selection.toJSON()));
  tr.setStoredMarks(transaction.storedMarks);
  next(tr.scrollIntoView());
  undo?.stopCapturing();
  return true;
}
