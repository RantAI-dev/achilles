// How an image of the document sits in the text: an element React draws into. It writes nothing.
import type { Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { NodeViewConstructor } from '@tiptap/pm/view';
import { portalsOf, type PortalContent } from './portals';

const imageView =
  (editor: Editor): NodeViewConstructor =>
  (node, _view, getPos) => {
    const dom = document.createElement('div');
    dom.dataset.imageBox = '';
    const store = portalsOf(editor);
    let content: PortalContent & { kind: 'image' } = { kind: 'image', node, selected: false, getPos };
    const key = store.add(dom, content);
    const show = (change: Partial<typeof content>) => {
      content = { ...content, ...change };
      store.set(key, content);
    };
    return {
      dom,
      update(next) {
        if (next.type !== content.node.type) return false;
        if (next !== content.node) show({ node: next });
        return true;
      },
      selectNode: () => show({ selected: true }),
      deselectNode: () => show({ selected: false }),
      // The controls on the image keep their own keys and presses.
      stopEvent: (event) => !!(event.target as Element).closest?.('[data-image-menu]'),
      ignoreMutation: () => true,
      destroy: () => store.remove(key),
    };
  };

export const imageViewPlugin = (editor: Editor): Plugin => new Plugin({ props: { nodeViews: { image: imageView(editor) } } });
