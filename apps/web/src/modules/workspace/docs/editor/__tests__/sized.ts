// Editors with large documents, and what they wrote and refused.
import type { Editor, Extensions } from '@tiptap/core';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { createDocEditor } from '../docEditor';
import { loaded, p } from './helpers';

/** Nine of them are more than one update may carry; each is within the limit of a text block. */
export const long = (letter: string) => letter.repeat(90_000);
export const longParagraphs = (count: number) => Array.from({ length: count }, (_, at) => p(long('abcdefghijkl'[at])));

export interface Watched {
  doc: Y.Doc;
  editor: Editor;
  /** The size of each update this editor made. */
  sizes: number[];
  refused: number;
  /** What each refused undo or redo step would have brought back. */
  steps: PmNode[][];
  undoManager: Y.UndoManager;
}

const open: Editor[] = [];

export function closeAll(): void {
  for (const editor of open.splice(0)) editor.destroy();
}

export async function watched(blocks: PmNode[], extensions: Extensions = []): Promise<Watched> {
  const doc = loaded(...blocks);
  const made = { doc, sizes: [] as number[], refused: 0, steps: [] as PmNode[][] } as Watched;
  made.editor = createDocEditor({
    doc,
    editable: true,
    extensions,
    onChangeTooLarge: () => (made.refused += 1),
    onStepTooLarge: (text) => made.steps.push(text),
  });
  open.push(made.editor);
  // The binding renders on the next turn of the loop.
  await new Promise((done) => setTimeout(done, 0));
  made.undoManager = yUndoPluginKey.getState(made.editor.state)!.undoManager;
  doc.on('update', (update: Uint8Array) => made.sizes.push(update.length));
  return made;
}
