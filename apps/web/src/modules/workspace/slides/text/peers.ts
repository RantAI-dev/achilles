// The carets of others in the open body, drawn by the parts of Docs.
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { DecorationSet, type EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { readCursor } from '../../docs/carets/cursorState';
import { caretDecorations, sameDrawing } from '../../docs/carets/decorations';
import type { Peer } from '../../docs/carets/peers';

export interface TextPeer {
  connId: string;
  userId: string;
  name: string;
  /** As another client sent it: it is checked here, and one of another body shows nothing. */
  caret: unknown;
}

const peersKey = new PluginKey<{ peers: readonly Peer[]; drawn: DecorationSet }>('slideTextPeers');

const read = (peers: readonly TextPeer[]): Peer[] =>
  peers.map(({ connId, userId, name, caret }) => ({
    connId, userId, name, role: 'editor', cursor: readCursor({ cursor: caret }), movedAt: 0, moved: 0, heard: 0,
  }));

export const peersPlugin = () =>
  new Plugin({
    key: peersKey,
    state: {
      init: () => ({ peers: [] as readonly Peer[], drawn: DecorationSet.empty }),
      apply(tr, held, _old, state) {
        const told = tr.getMeta(peersKey) as readonly Peer[] | undefined;
        const arrived = (tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin;
        if (told || arrived) {
          const peers = told ?? held.peers;
          return { peers, drawn: caretDecorations(state, peers) };
        }
        return tr.docChanged ? { ...held, drawn: held.drawn.map(tr.mapping, tr.doc) } : held;
      },
    },
    props: { decorations: (state) => peersKey.getState(state)?.drawn },
    view: (view) => {
      let frame = 0;
      // What was written here reaches the shared document after the state has it, and a redraw beside a
      // composition can end it. So the exact places come a moment later.
      const settle = () => {
        frame = 0;
        if (view.isDestroyed || view.composing) return;
        const { peers, drawn } = peersKey.getState(view.state)!;
        if (!sameDrawing(drawn, caretDecorations(view.state, peers))) view.dispatch(view.state.tr.setMeta(peersKey, peers));
      };
      const later = () => void (frame ||= requestAnimationFrame(settle));
      view.dom.addEventListener('compositionend', later);
      return {
        update(_, before) {
          if (before.doc !== view.state.doc && peersKey.getState(view.state)!.peers.length > 0) later();
        },
        destroy() {
          cancelAnimationFrame(frame);
          view.dom.removeEventListener('compositionend', later);
        },
      };
    },
  });

export function showPeers(view: EditorView, peers: readonly TextPeer[]): void {
  if (peers.length === 0 && peersKey.getState(view.state)!.peers.length === 0) return;
  view.dispatch(view.state.tr.setMeta(peersKey, read(peers)).setMeta('addToHistory', false));
}
