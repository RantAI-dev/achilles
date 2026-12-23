// Mends a shared tree the editor cannot show, and keeps the editor read-only until it can. The binding
// leaves out of the editor what does not fit, so the mending works on the shared tree itself.
import { Extension } from '@tiptap/core';
import type { Node, NodeType, Schema } from '@tiptap/pm/model';
import { Plugin, type EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { DocClock } from '../../../../lib/docSync/types';

/** A mend is this person's change, so it is sent; it is not the editor's, so undo leaves it. */
export const MEND_ORIGIN = Symbol('docEditor.mend');

/** A random wait, so that several people do not all mend the same thing. */
const WAIT_MIN_MS = 200;
const WAIT_SPREAD_MS = 1800;

/** These go when nothing is left in them; a row goes by `bareRows`. Everything else gets a paragraph. */
const REMOVABLE = new Set(['bulletList', 'orderedList', 'taskList', 'table']);

/**
 * The rows without cells that no cell of a row above reaches into. The others are a table as it
 * should be. Takes the row spans of the cells of each row.
 */
function bareRows(rows: number[][]): number[] {
  const bare: number[] = [];
  let reached = 0;
  rows.forEach((spans, row) => {
    if (spans.length === 0 && row >= reached) bare.push(row);
    for (const span of spans) reached = Math.max(reached, row + span);
  });
  return bare;
}

// The schema takes such a row, so the binding does not report it.
const holdsBareRow = new WeakMap<Node, boolean>();

function hasBareRow(node: Node): boolean {
  let found = holdsBareRow.get(node);
  if (found !== undefined) return found;
  found =
    node.type.name === 'table' &&
    bareRows(node.content.content.map((row) => row.content.content.map((cell) => Number(cell.attrs.rowspan) || 1)))
      .length > 0;
  for (const child of node.content.content) {
    if (!child.isTextblock && !child.isLeaf && hasBareRow(child)) found = true;
  }
  holdsBareRow.set(node, found);
  return found;
}

const isBroken = (state: EditorState): boolean =>
  ySyncPluginKey.getState(state)?.binding.invalidContentError != null || hasBareRow(state.doc);

const elements = (node: Y.XmlFragment): Y.XmlElement[] =>
  node.toArray().filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);

const holdsNothing = (node: Y.XmlFragment): boolean =>
  node.toArray().every((child) => child instanceof Y.XmlText && child.length === 0);

/** Whether the children fit the content of the type, read as the binding reads them. */
function fits(schema: Schema, type: NodeType, children: unknown[]): boolean {
  let match = type.contentMatch;
  for (const child of children) {
    if (child instanceof Y.XmlText && child.length === 0) continue;
    const name = child instanceof Y.XmlElement ? child.nodeName : 'text';
    const next = schema.nodes[name] && match.matchType(schema.nodes[name]);
    if (!next) return false;
    match = next;
  }
  return match.validEnd;
}

/** Mends the inside of `node`, the deepest first. True when `node` itself is to go. */
function mendInside(schema: Schema, node: Y.XmlFragment, type: NodeType): boolean {
  for (let at = node.length - 1; at >= 0; at -= 1) {
    const child: unknown = node.get(at);
    const childType = child instanceof Y.XmlElement ? schema.nodes[child.nodeName] : undefined;
    if (childType && mendInside(schema, child as Y.XmlElement, childType)) node.delete(at, 1);
  }
  if (type.name === 'table') {
    const spans = node.toArray().map((row) => {
      if (!(row instanceof Y.XmlElement) || row.nodeName !== 'tableRow') return [1];
      const cells = elements(row);
      // A row with anything in it stays: loose text would go with it.
      if (cells.length === 0 && !holdsNothing(row)) return [1];
      return cells.map((cell) => Number(cell.getAttribute('rowspan')) || 1);
    });
    for (const row of bareRows(spans).reverse()) node.delete(row, 1);
  }
  if (REMOVABLE.has(type.name) && holdsNothing(node)) return true;
  const children = node.toArray();
  if (!fits(schema, type, children)) {
    const paragraph = new Y.XmlElement('paragraph');
    if (fits(schema, type, [paragraph, ...children])) node.insert(0, [paragraph]);
  }
  return false;
}

export interface MendingOptions {
  doc: Y.Doc;
  clock: DocClock;
  /** From 0 to 1, as `Math.random`. */
  random(): number;
  onBroken?: () => void;
  onMended?: () => void;
}

export function mending({ doc, clock, random, onBroken, onMended }: MendingOptions) {
  return Extension.create({
    name: 'mending',

    addProseMirrorPlugins() {
      const { editor } = this;
      return [
        new Plugin({
          props: { editable: (state) => !hasBareRow(state.doc) },
          view: (view) => {
            let broken = false;
            let tried = false;
            let timer: unknown = null;
            const cancel = () => {
              if (timer !== null) clock.clearTimeout(timer);
              timer = null;
            };
            const mend = () => {
              timer = null;
              if (view.isDestroyed) return;
              tried = true;
              const { schema } = view.state;
              doc.transact(() => mendInside(schema, doc.getXmlFragment('default'), schema.topNodeType), MEND_ORIGIN);
            };
            // Runs on every change of the state or of the right to edit.
            const check = () => {
              if (isBroken(view.state) !== broken) {
                broken = !broken;
                (broken ? onBroken : onMended)?.();
                // The one who was told may have destroyed the editor.
                if (view.isDestroyed) return;
              }
              if (!broken || !editor.options.editable) cancel();
              else if (timer === null && !tried) {
                timer = clock.setTimeout(mend, WAIT_MIN_MS + random() * WAIT_SPREAD_MS);
              }
            };
            // What could not be mended is tried again once somebody changes the document.
            const changed = (_update: Uint8Array, origin: unknown) => {
              if (origin === MEND_ORIGIN) return;
              tried = false;
              check();
            };
            doc.on('update', changed);
            check();
            return {
              update: check,
              destroy() {
                cancel();
                doc.off('update', changed);
              },
            };
          },
        }),
      ];
    },
  });
}
