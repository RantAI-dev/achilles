// Images in a shared document.
import { Extension, type Editor } from '@tiptap/core';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import { ImagePlus } from 'lucide-react';
import type { DocPart } from '../editor/parts';
import { imageViewPlugin } from './imageNodeView';
import { ImageOverlay } from './ImageOverlay';
import { ImageToolbar } from './ImageToolbar';
import { canAddImage, uploadsOf } from './imageUploads';
import { pendingPlaces } from './pendingPlaces';

/**
 * Files that were pasted or dropped, and the way to the menu of an image. A paste that also brings
 * text is left to the paste of text.
 */
function imageInput(editor: Editor): Plugin {
  return new Plugin({
    props: {
      // The keys of a context menu take the focus to the menu of a selected image.
      handleKeyDown(view, event) {
        if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return false;
        const { selection } = view.state;
        if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return false;
        const button = (view.nodeDOM(selection.from) as HTMLElement).querySelector<HTMLElement>('[data-image-menu] button');
        button?.focus();
        return !!button;
      },
      handlePaste(view, event) {
        const data = event.clipboardData;
        const files = Array.from(data?.files ?? []);
        const uploads = uploadsOf(editor);
        if (!uploads || files.length === 0 || data!.getData('text/plain').trim() !== '') return false;
        uploads.add(files, view.state.selection.head);
        return true;
      },
      handleDOMEvents: {
        drop(view, event) {
          const files = Array.from(event.dataTransfer?.files ?? []);
          const uploads = uploadsOf(editor);
          if (!uploads || files.length === 0 || !view.editable) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          uploads.add(files, at?.pos ?? view.state.selection.head);
          return true;
        },
      },
    },
  });
}

export const imagesPart: DocPart = {
  name: 'images',
  extensions: () => [
    Extension.create({
      name: 'docImages',
      addProseMirrorPlugins() {
        return [imageViewPlugin(this.editor), pendingPlaces(this.editor), imageInput(this.editor)];
      },
    }),
  ],
  Toolbar: ImageToolbar,
  Overlay: ImageOverlay,
  slashItems: [
    {
      id: 'image',
      label: 'Image',
      keywords: ['picture', 'photo', 'upload'],
      icon: ImagePlus,
      group: 'insert',
      canRun: canAddImage,
      run: (editor) => uploadsOf(editor)?.choose(),
    },
  ],
};
