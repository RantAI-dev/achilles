// A composition is one undo step, however long the person takes to choose the next word.
import { Plugin, type EditorState } from '@tiptap/pm/state';
import type * as Y from 'yjs';
import { fromBinding } from './ownChanges';

export type StepCapture = Pick<Y.UndoManager, 'captureTimeout' | 'stopCapturing'>;

/** ProseMirror writes what the browser changed last up to 20 ms after `compositionend`. */
const LAST_WRITE_MS = 50;

/** Of one undo manager, which several editors may write through. */
interface Hold {
  /** The plugin whose composition keeps the step open. */
  by: object | null;
  /** The manager's own time, while it is held. */
  captureTimeout: number;
  /** Runs from the end of the composition to its last write. */
  ending?: ReturnType<typeof setTimeout>;
  /** When the last composition ended, unless this person wrote something else since. */
  endedAt: number | null;
}

const holds = new WeakMap<StepCapture, Hold>();

function holdOf(manager: StepCapture): Hold {
  const hold = holds.get(manager) ?? { by: null, captureTimeout: manager.captureTimeout, endedAt: null };
  holds.set(manager, hold);
  return hold;
}

function release(manager: StepCapture, hold: Hold): void {
  if (!hold.by) return;
  clearTimeout(hold.ending);
  hold.ending = undefined;
  hold.by = null;
  manager.captureTimeout = hold.captureTimeout;
}

/**
 * One for each editor. Whatever ends the current step meanwhile, an action or an undo, still does.
 * Compositions that follow each other as quickly as typing are one step: Korean has one for each syllable.
 */
export function composedStep(managerOf: (state: EditorState) => StepCapture | undefined): Plugin {
  const me = {};
  const withHold = (state: EditorState, run: (manager: StepCapture, hold: Hold) => void) => {
    const manager = managerOf(state);
    if (manager) run(manager, holdOf(manager));
    return false;
  };
  const leave = (state: EditorState) => withHold(state, (manager, hold) => hold.by === me && release(manager, hold));
  return new Plugin({
    view: (view) => ({
      update: () => void (view.editable || leave(view.state)),
      destroy: () => void leave(view.state),
    }),
    appendTransaction(transactions, _before, state) {
      // Also within the time for the last write: a space ends a syllable and is typed by the same key.
      if (transactions.some((tr) => tr.docChanged && !fromBinding(tr) && !tr.getMeta('composition'))) withHold(state, (_manager, hold) => (hold.endedAt = null));
      return null;
    },
    props: {
      handleDOMEvents: {
        compositionstart: (view) =>
          withHold(view.state, (manager, hold) => {
            // ProseMirror too goes on when the browser starts one again that has not ended.
            if (!view.editable || (hold.by === me && !hold.ending)) return;
            release(manager, hold);
            if (hold.endedAt === null || Date.now() - hold.endedAt >= manager.captureTimeout) manager.stopCapturing();
            hold.by = me;
            hold.captureTimeout = manager.captureTimeout;
            manager.captureTimeout = Infinity;
          }),
        compositionend: (view) =>
          withHold(view.state, (manager, hold) => {
            if (hold.by !== me) return;
            hold.endedAt = Date.now();
            clearTimeout(hold.ending);
            hold.ending = setTimeout(() => release(manager, hold), LAST_WRITE_MS);
          }),
        // A browser that drops a composition, as when its text is taken away, may not say so.
        keydown: (view, event) =>
          withHold(view.state, (manager, hold) => {
            if (!hold.ending && !event.isComposing && event.keyCode !== 229) release(manager, hold);
          }),
      },
    },
  });
}
