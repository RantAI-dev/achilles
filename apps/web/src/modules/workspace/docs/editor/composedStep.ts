// A composition is one undo step, however long the person takes to choose the next word.
import { Plugin, type EditorState } from '@tiptap/pm/state';
import type * as Y from 'yjs';

export type StepCapture = Pick<Y.UndoManager, 'captureTimeout' | 'stopCapturing'>;

/** ProseMirror writes what the browser changed last up to 20 ms after `compositionend`. */
const LAST_WRITE_MS = 50;

/** One for each editor. Whatever ends the current step meanwhile, an action or an undo, still does. */
export function composedStep(managerOf: (state: EditorState) => StepCapture | undefined): Plugin {
  let release: (() => void) | null = null;
  let ending: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(ending);
    ending = undefined;
    release?.();
    release = null;
  };
  return new Plugin({
    view: () => ({
      update: (view) => {
        if (!view.editable) end();
      },
      destroy: end,
    }),
    props: {
      handleDOMEvents: {
        compositionstart(view) {
          end();
          const manager = view.editable ? managerOf(view.state) : undefined;
          if (!manager) return false;
          const { captureTimeout } = manager;
          manager.stopCapturing();
          manager.captureTimeout = Infinity;
          release = () => void (manager.captureTimeout = captureTimeout);
          return false;
        },
        compositionend() {
          clearTimeout(ending);
          ending = setTimeout(end, LAST_WRITE_MS);
          return false;
        },
        // A browser that drops a composition, as when its text is taken away, may not say so.
        keydown(_view, event) {
          if (!ending && !event.isComposing && event.keyCode !== 229) end();
          return false;
        },
      },
    },
  });
}
