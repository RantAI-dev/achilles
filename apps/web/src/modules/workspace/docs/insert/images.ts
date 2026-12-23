// Images in a shared document.
import { Extension } from '@tiptap/core';
import type { DocPart } from '../editor/parts';
import { imageViewPlugin } from './imageNodeView';
import { ImageOverlay } from './ImageOverlay';

export const imagesPart: DocPart = {
  name: 'images',
  extensions: () => [
    Extension.create({
      name: 'docImages',
      addProseMirrorPlugins() {
        return [imageViewPlugin(this.editor)];
      },
    }),
  ],
  Overlay: ImageOverlay,
};
