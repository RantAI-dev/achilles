// Formatted paste in a shared document.
import { Extension } from '@tiptap/core';
import type { DocPart } from '../editor/parts';
import { pasteInput } from './pasteInput';

export const pastePart: DocPart = {
  name: 'paste',
  extensions: () => [
    Extension.create({
      name: 'docPaste',
      addProseMirrorPlugins() {
        return [pasteInput(this.editor)];
      },
    }),
  ],
};
