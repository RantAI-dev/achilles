// Repairs what a local change inserted or changed to values the server takes, in the same dispatch,
// so the binding never sees another state. What the change did not touch stays as it is.
import { Extension } from '@tiptap/core';
import type { Mark, Node } from '@tiptap/pm/model';
import { Plugin, type EditorState, type Transaction } from '@tiptap/pm/state';
import { AddMarkStep, RemoveMarkStep, type Step } from '@tiptap/pm/transform';
import { cleanAttrs } from './attributeRules';
import { fromBinding } from './ownChanges';

type Range = [from: number, to: number];
/** The attributes of a node or mark with only allowed values, `attrs` itself when they all are, null when it has to go. */
type CleanAttrs = (type: string, attrs: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>> | null;

/** What one step made new, in the document after it. */
function madeBy(step: Step): Range[] {
  // These three change no size, so their step maps are empty.
  const { pos } = step as { pos?: number };
  if (pos !== undefined) return [[pos, pos + 1]];
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return [[step.from, step.to]];
  const ranges: Range[] = [];
  step.getMap().forEach((_from, _to, from, to) => ranges.push([from, to]));
  return ranges;
}

function changedRanges(transactions: readonly Transaction[]): Range[] {
  let ranges: Range[] = [];
  for (const step of transactions.flatMap((tr) => tr.steps)) {
    const map = step.getMap();
    ranges = ranges.map(([from, to]): Range => [map.map(from, -1), map.map(to, 1)]);
    ranges.push(...madeBy(step));
  }
  return ranges;
}

/** The mark itself, another with allowed attributes, or null when it has to go. */
function cleanMark(mark: Mark, clean: CleanAttrs): Mark | null {
  const attrs = clean(mark.type.name, mark.attrs);
  if (attrs === null) return null;
  return attrs === mark.attrs ? mark : mark.type.create(attrs);
}

function repair(state: EditorState, ranges: Range[], clean: CleanAttrs): Transaction | null {
  const { tr, doc } = state;
  const gone = new Map<number, Node>();
  const attrs: [pos: number, name: string, value: unknown][] = [];

  // Only text outside a code block carries marks, and code carries no other beside it.
  const marks = (node: Node, from: number, to: number, inCode: boolean) => {
    for (const mark of node.marks) {
      const excluded = node.marks.some((other) => other !== mark && other.type.excludes(mark.type));
      const next = inCode || excluded || !node.isText ? null : cleanMark(mark, clean);
      if (next === mark) continue;
      tr.removeMark(from, to, mark);
      if (next) tr.addMark(from, to, next);
    }
  };

  for (const [from, to] of ranges) {
    doc.nodesBetween(from, Math.min(to, doc.content.size), (node, pos, parent) => {
      const opened = pos >= from && pos < to;
      if (node.isText) {
        marks(node, Math.max(pos, from), Math.min(pos + node.nodeSize, to), !!parent?.type.spec.code);
        return;
      }
      if (!opened) return;
      const next = clean(node.type.name, node.attrs);
      if (next === null) {
        gone.set(pos, node);
        return;
      }
      for (const name of Object.keys(next)) {
        if (next[name] !== node.attrs[name]) attrs.push([pos, name, next[name]]);
      }
      if (node.isInline) marks(node, pos, pos + node.nodeSize, false);
    });
  }

  for (const [pos, name, value] of attrs) tr.setNodeAttribute(pos, name, value);
  // From the end, so the earlier positions stay true.
  for (const [pos, node] of [...gone].sort(([a], [b]) => b - a)) tr.delete(pos, pos + node.nodeSize);
  if (!tr.docChanged) return null;
  // An appended transaction would otherwise forget the marks chosen for what is typed next.
  return tr.setStoredMarks(state.storedMarks).setMeta('preventAutolink', true);
}

export const cleanDocument = (clean: CleanAttrs) => Extension.create({
  name: 'cleanDocument',
  // Last, so that what other plugins append to a change is repaired too.
  priority: 1,

  addProseMirrorPlugins: () => [
    new Plugin({
      appendTransaction(transactions, _oldState, state) {
        const root: Transaction = transactions[0].getMeta('appendedTransaction') ?? transactions[0];
        if (fromBinding(root) || !root.docChanged) return null;
        return repair(state, changedRanges(transactions), clean);
      },
    }),
  ],
});

export const CleanDocument = cleanDocument(cleanAttrs);
