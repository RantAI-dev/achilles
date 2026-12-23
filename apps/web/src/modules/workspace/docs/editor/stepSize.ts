// Measures an undo or redo step before it runs. The undo manager writes to the shared document
// itself, so a step that may be large is tried first on a copy of the document.
import { Extension, type Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { yUndoPluginKey, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { PmNode } from '../../../../lib/docCodec';
import { MAX_UPDATE_BYTES, writtenParts } from './changeSize';
import { breaksLimit } from './docLimits';

export type StepKind = 'undo' | 'redo';

type StackItem = Y.UndoManager['undoStack'][number];

/** The structs that hold a clock range of `deleted`. */
function* structsOf(doc: Y.Doc, deleted: StackItem['deletions']): Generator<Y.Item> {
  for (const [client, ranges] of deleted.clients) {
    const structs = doc.store.clients.get(client) ?? [];
    for (const { clock, len } of ranges) {
      for (let at = Y.findIndexSS(structs as Y.Item[], clock); at < structs.length; at += 1) {
        const struct = structs[at];
        if (struct.id.clock >= clock + len) break;
        if (struct instanceof Y.Item) yield struct;
      }
    }
  }
}

/** More than one item takes besides what it holds. */
const ITEM_BYTES = 30;

function bytesIn({ content }: Y.Item): number {
  if (content instanceof Y.ContentString) return ITEM_BYTES + 3 * content.str.length;
  if (content instanceof Y.ContentFormat) return ITEM_BYTES + JSON.stringify([content.key, content.value]).length;
  if (content instanceof Y.ContentDeleted) return 0;
  return ITEM_BYTES + JSON.stringify(content instanceof Y.ContentType ? '' : content.getContent()).length;
}

/**
 * Whether the next step may bring back much, judged by the items alone. It looks further down the
 * stack only past steps that may turn out to change nothing.
 */
function mayBeLarge(doc: Y.Doc, stack: StackItem[]): boolean {
  let bytes = 0;
  for (let at = stack.length - 1; at >= 0; at -= 1) {
    for (const item of structsOf(doc, stack[at].deletions)) bytes += bytesIn(item);
    if (bytes > MAX_UPDATE_BYTES / 2) return true;
    for (const item of structsOf(doc, stack[at].insertions)) if (!item.deleted) return false;
  }
  return false;
}

/** A copy that keeps what was deleted, and knows what was brought back before. */
function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ gc: false });
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  copy.clientID = doc.clientID;
  copy.transact((transaction) => {
    for (const structs of doc.store.clients.values()) {
      for (const struct of structs) {
        if (!(struct instanceof Y.Item) || !struct.redone) continue;
        const { client, clock } = struct.id;
        Y.getItemCleanStart(transaction, struct.id);
        Y.getItemCleanEnd(transaction, copy.store, Y.createID(client, clock + struct.length - 1));
        (Y.getItem(copy.store, struct.id) as Y.Item).redone = struct.redone;
      }
    }
  });
  return copy;
}

/** The step run on a copy: the bytes it would send, and the document it would leave. */
export function tryStep(manager: Y.UndoManager, kind: StepKind, editor: Editor): { bytes: number; doc: Node } {
  const shared = manager.doc;
  const copy = copyOf(shared);
  const fragment = copy.getXmlFragment('default');
  const trial = new Y.UndoManager(fragment, { deleteFilter: manager.deleteFilter });
  trial.undoStack = [...manager.undoStack];
  trial.redoStack = [...manager.redoStack];
  let bytes = 0;
  copy.on('update', (update: Uint8Array) => (bytes += update.length));
  trial[kind]();
  const doc = yXmlFragmentToProseMirrorRootNode(fragment, editor.schema);
  trial.destroy();
  copy.destroy();
  return { bytes, doc };
}

/** The text a step would bring back, a paragraph for each block of it. */
function asBlocks(parts: unknown[]): PmNode[] {
  const blocks: PmNode[] = [];
  const read = (part: unknown, into: string[]) => {
    if (Array.isArray(part)) for (const one of part) read(one, into);
    const node = part as PmNode | null;
    if (node?.text) into.push(node.text);
    else if (node?.content) {
      const inner: string[] = [];
      read(node.content, inner);
      if (inner.length > 0) blocks.push({ type: 'paragraph', content: [{ type: 'text', text: inner.join('') }] });
    }
  };
  for (const part of parts) {
    const loose: string[] = [];
    read(part, loose);
    if (loose.length > 0) blocks.push({ type: 'paragraph', content: [{ type: 'text', text: loose.join('') }] });
  }
  return blocks;
}

export const stepGuard = ({ onRefused }: { onRefused?: (text: PmNode[]) => void }) =>
  Extension.create({
    name: 'stepGuard',

    addProseMirrorPlugins() {
      const { editor } = this;
      return [
        new Plugin({
          view: (view) => {
            const manager = yUndoPluginKey.getState(view.state)?.undoManager;
            if (!manager) return {};
            const guard = (kind: StepKind) => {
              const run = manager[kind];
              manager[kind] = () => {
                const stack = kind === 'undo' ? manager.undoStack : manager.redoStack;
                if (editor.isEditable && mayBeLarge(manager.doc, stack)) {
                  const { bytes, doc } = tryStep(manager, kind, editor);
                  if (bytes > MAX_UPDATE_BYTES || breaksLimit(editor.state.doc, doc)) {
                    onRefused?.(asBlocks(writtenParts(editor.state.doc, doc)));
                    return null;
                  }
                }
                return run.call(manager);
              };
            };
            guard('undo');
            guard('redo');
            return {};
          },
        }),
      ];
    },
  });
