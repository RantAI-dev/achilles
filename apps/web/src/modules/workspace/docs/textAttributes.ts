import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

/** What the text is to a screen reader. It keeps its tab stop while read-only, to be scrolled and copied. */
export const TextAttributes = Extension.create({
  name: 'textAttributes',
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        props: {
          attributes: (): Record<string, string> => ({
            role: 'textbox',
            'aria-multiline': 'true',
            'aria-label': 'Document text',
            'aria-readonly': String(!editor.isEditable),
            tabindex: '0',
          }),
        },
      }),
    ];
  },
});
