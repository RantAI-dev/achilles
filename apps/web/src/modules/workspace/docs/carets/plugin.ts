// The editor plugin of the carets: it draws the others and tells the session where this person is.
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { DecorationSet, type EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { DocSession } from '../../../../lib/docSync/types';
import { caretDecorations, sameDrawing } from './decorations';
import type { CaretEnv } from './env';
import { placeFlag } from './flag';
import { peersOf, type Peers } from './peers';
import { cursorAt } from './positions';
import { createCaretSender } from './sender';

export const caretKey = new PluginKey<DecorationSet>('docCarets');

/** How long the name stays after the caret moved. */
const FLAG_MS = 3_000;

export function caretPlugin(session: DocSession, env: CaretEnv): Plugin<DecorationSet> {
  const peers = peersOf(session, env.clock.now);
  return new Plugin<DecorationSet>({
    key: caretKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set, _old, state) {
        const drawn = tr.getMeta(caretKey) as DecorationSet | undefined;
        if (drawn) return drawn;
        if (!tr.docChanged) return set;
        // The binding replaces the text for another person's change, so the places are found again.
        const remote = (tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin;
        return remote ? caretDecorations(state, peers.list()) : set.map(tr.mapping, tr.doc);
      },
    },
    props: { decorations: (state) => caretKey.getState(state) },
    view: (view) => caretView(view, session, peers, env),
  });
}

/** A viewer's text takes no focus: its caret is in the text while the browser's selection is. */
function holdsCaret(view: EditorView): boolean {
  if (view.hasFocus()) return true;
  if (view.editable) return false;
  const selection = view.dom.ownerDocument.getSelection();
  return !!selection?.anchorNode && view.dom.contains(selection.anchorNode) && view.dom.contains(selection.focusNode);
}

function caretView(view: EditorView, session: DocSession, peers: Peers, env: CaretEnv) {
  const { clock } = env;
  const sender = createCaretSender({ send: (state) => session.setAwareness(state), clock, visible: env.visible });
  let cancelFrame: (() => void) | null = null;
  let flagTimer: unknown = null;
  let stale = false;

  const report = (active = holdsCaret(view)) => sender.update(active, () => cursorAt(view.state));

  const showFlags = () => {
    if (flagTimer !== null) clock.clearTimeout(flagTimer);
    flagTimer = null;
    const movedAt = new Map(peers.list().map((peer) => [peer.connId, peer.movedAt]));
    let next = Infinity;
    for (const caret of view.dom.querySelectorAll<HTMLElement>('[data-doc-caret]')) {
      const left = (movedAt.get(caret.dataset.docCaret!) ?? -Infinity) + FLAG_MS - clock.now();
      caret.toggleAttribute('data-shown', left > 0);
      if (left <= 0) continue;
      next = Math.min(next, left);
      placeFlag(caret, view.dom);
    }
    if (next !== Infinity) flagTimer = clock.setTimeout(schedule, next);
  };

  const paint = () => {
    // A redraw beside a composition can end it, so ours waits. Another person's text does not.
    if (stale && !view.composing) {
      stale = false;
      const next = caretDecorations(view.state, peers.list());
      if (!sameDrawing(caretKey.getState(view.state)!, next)) {
        view.dispatch(view.state.tr.setMeta(caretKey, next).setMeta('addToHistory', false));
      }
    }
    showFlags();
    // Only now: the redraw's own transaction needs no second frame.
    cancelFrame = null;
  };
  // One frame for all that arrives until then, and one reading of the layout.
  function schedule() {
    cancelFrame ??= env.frame(paint);
  }
  const redraw = () => {
    stale = true;
    schedule();
  };

  const focused = () => report();
  const blurred = (event: FocusEvent) => {
    if (!view.dom.contains(event.relatedTarget as Node | null)) report(false);
  };
  const selected = () => {
    if (!view.editable) report();
  };
  const document = view.dom.ownerDocument;
  view.dom.addEventListener('focusin', focused);
  view.dom.addEventListener('focusout', blurred);
  // ProseMirror has not finished yet: the next frame looks again whether it composes.
  view.dom.addEventListener('compositionend', schedule);
  document.addEventListener('selectionchange', selected);
  const unsubscribe = peers.subscribe(redraw);
  const unwatch = env.onVisibility(() => report());
  if (peers.list().length > 0) redraw();

  return {
    update(_: EditorView, previous: { doc: unknown }) {
      report();
      if (peers.list().length === 0) return;
      // A change made here reaches the shared document only now: the places are exact from the next frame.
      if (previous.doc !== view.state.doc) redraw();
      else schedule();
    },
    destroy() {
      cancelFrame?.();
      if (flagTimer !== null) clock.clearTimeout(flagTimer);
      view.dom.removeEventListener('focusin', focused);
      view.dom.removeEventListener('focusout', blurred);
      view.dom.removeEventListener('compositionend', schedule);
      document.removeEventListener('selectionchange', selected);
      unsubscribe();
      unwatch();
      // Also when a new document replaces this one: nothing of the old may be sent under the new.
      sender.destroy();
    },
  };
}
