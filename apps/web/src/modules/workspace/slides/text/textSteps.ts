// Where the text of each undo step was. The deck has one undo for all its boxes, so a step tells
// which body to open again and where the caret was.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { CaretCursor } from '../../docs/carets/cursorState';
import { cursorAt, placeOf } from '../../docs/carets/positions';
import { fromBinding } from '../../docs/editor/ownChanges';
import type { BodyPlace } from '../model/deckModel';
import { samePlace } from './textModel';

/** The origin of what the editor writes, which the deck's undo manager tracks beside its own (W4). */
export const TEXT_ORIGIN: unknown = ySyncPluginKey;

export interface TextStep {
  place: BodyPlace;
  /** Before the change that the step takes back. */
  caret: CaretCursor | null;
}

interface OpenBody {
  place: BodyPlace;
  /** Before the latest change made here, and before the one that arrives now. */
  before(): CaretCursor | null;
  now(): CaretCursor | null;
  putCaret(caret: CaretCursor): void;
}

const openIn = new WeakMap<Y.Doc, OpenBody>();
const STEP = Symbol('text step');

interface StackEvent {
  stackItem: { meta: Map<unknown, unknown> };
  origin: unknown;
}

/**
 * Marks the steps of `manager` that changed a body. `onStep` runs when such a step was undone or
 * redone while its body is not open; in the open one the caret goes back by itself.
 */
export function followTextSteps(manager: Y.UndoManager, onStep: (step: TextStep) => void): () => void {
  const added = ({ stackItem, origin }: StackEvent) => {
    const open = openIn.get(manager.doc);
    if (origin === TEXT_ORIGIN) {
      if (open) stackItem.meta.set(STEP, { place: open.place, caret: open.before() } satisfies TextStep);
      return;
    }
    // The other direction of the step that is being taken back.
    const from = origin === manager ? (manager.currStackItem?.meta.get(STEP) as TextStep | undefined) : undefined;
    if (!from) return;
    const caret = open && samePlace(open.place, from.place) ? open.now() : from.caret;
    stackItem.meta.set(STEP, { place: from.place, caret } satisfies TextStep);
  };
  const popped = ({ stackItem }: StackEvent) => {
    const step = stackItem.meta.get(STEP) as TextStep | undefined;
    if (!step) return;
    const open = openIn.get(manager.doc);
    if (!open || !samePlace(open.place, step.place)) onStep(step);
    else if (step.caret) open.putCaret(step.caret);
  };
  manager.on('stack-item-added', added);
  manager.on('stack-item-popped', popped);
  return () => {
    manager.off('stack-item-added', added);
    manager.off('stack-item-popped', popped);
  };
}

export function putCaret(view: EditorView, caret: CaretCursor): boolean {
  const at = placeOf(view.state, caret);
  if (at) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at.anchor, at.head)).setMeta('addToHistory', false));
  return at !== null;
}

const beforeKey = new PluginKey<CaretCursor | null>('slideTextSteps');

/** The caret before the change that arrives now. The library keeps it until all of it is shown. */
function beforeArrival(state: EditorState): CaretCursor | null {
  const { anchor, head } = ySyncPluginKey.getState(state)?.binding.beforeTransactionSelection ?? {};
  return anchor && head ? { anchor, head } : null;
}

export const textSteps = (doc: Y.Doc, place: BodyPlace) =>
  Extension.create({
    name: 'slideTextSteps',
    addProseMirrorPlugins: () => [
      new Plugin<CaretCursor | null>({
        key: beforeKey,
        state: {
          init: () => null,
          // Asked now: the binding forgets the old places when it writes the change. What a plugin
          // appended has no places of its own yet.
          apply: (tr, held, old) => (!tr.docChanged || fromBinding(tr) || tr.getMeta('appendedTransaction') ? held : cursorAt(old)),
        },
        view: (view) => {
          const open: OpenBody = {
            place,
            before: () => beforeKey.getState(view.state) ?? null,
            now: () => beforeArrival(view.state) ?? cursorAt(view.state),
            putCaret: (caret) => void putCaret(view, caret),
          };
          openIn.set(doc, open);
          return {
            destroy: () => {
              if (openIn.get(doc) === open) openIn.delete(doc);
            },
          };
        },
      }),
    ],
  });
