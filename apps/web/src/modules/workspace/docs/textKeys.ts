// What a key or a modified click does in the text, beyond the editor's own.
import { Extension } from '@tiptap/core';
import { Plugin, type EditorState } from '@tiptap/pm/state';
import { openLink } from './linkAddress';

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

function inList(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const { name } = $from.node(depth).type;
    if (name === 'listItem' || name === 'taskItem') return true;
  }
  return false;
}

/**
 * Tab indents in a list and leaves the text everywhere else, and after Escape it always leaves.
 * Answering true without preventing the default hands the key to the browser.
 */
export const TextKeys = Extension.create({
  name: 'textKeys',
  addProseMirrorPlugins() {
    const { editor } = this;
    let escaped = false;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            keydown(view, event) {
              if (event.key === 'Tab') {
                const leave = escaped || !inList(view.state);
                escaped = false;
                return leave && !event.ctrlKey && !event.metaKey && !event.altKey;
              }
              if (!MODIFIERS.has(event.key)) escaped = event.key === 'Escape';
              return false;
            },
            blur() {
              escaped = false;
              return false;
            },
            // While the text can be typed in, a plain click places the caret. Read-only, the browser
            // follows the link itself.
            click(_, event) {
              const link = (event.target as Element).closest?.('a[href]');
              if (!link || !editor.isEditable || !(event.ctrlKey || event.metaKey)) return false;
              event.preventDefault();
              openLink(link.getAttribute('href')!);
              return true;
            },
          },
        },
      }),
    ];
  },
});
