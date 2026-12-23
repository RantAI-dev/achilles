// The editor of one shared document. It never sets content: what it shows is the document's.
import { Editor } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { CleanDocument } from './cleanDocument';
import { docExtensions } from './extensions';
import { OwnChanges } from './ownChanges';

export interface DocEditorOptions {
  /** Loaded already: an empty editor would be shown for a document that is not. */
  doc: Y.Doc;
  editable: boolean;
  element?: HTMLElement;
  /** The document holds what the schema cannot show. The editor is read-only until it is mended. */
  onBroken?: () => void;
  onMended?: () => void;
}

export function createDocEditor({ doc, editable, element, onBroken, onMended }: DocEditorOptions): Editor {
  let broken = false;
  const editor = new Editor({
    element: element ?? document.createElement('div'),
    extensions: [...docExtensions({ document: doc }), OwnChanges, CleanDocument],
    editable,
    // Without it the binding deletes from the shared document what it cannot show, also for a viewer.
    enableContentCheck: true,
    onContentError: () => {
      if (broken) return;
      broken = true;
      onBroken?.();
    },
  });
  editor.on('transaction', () => {
    if (!broken || ySyncPluginKey.getState(editor.state)?.binding.invalidContentError !== null) return;
    broken = false;
    onMended?.();
  });
  return editor;
}
