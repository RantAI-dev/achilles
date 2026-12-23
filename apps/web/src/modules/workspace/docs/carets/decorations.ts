// How the carets and selections of others are drawn over the text. None of it takes room.
import type { EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { toneClass, toneForSeed } from '../../../../lib/calendarTone';
import { placeFlag } from './flag';
import type { Peer } from './peers';
import { placeOf } from './positions';

/** More than these hide the text they stand in. */
export const MAX_CARETS = 50;

/** The colour of a person: from the id, so it is the same on every screen. */
export const personTone = (userId: string): string => toneClass(toneForSeed(userId));

// No character and no padding in the line itself: letters and line breaks stay where they are.
function caretElement(view: EditorView, peer: Peer): HTMLElement {
  const document = view.dom.ownerDocument;
  const caret = document.createElement('span');
  caret.className = `${personTone(peer.userId)} group/caret relative select-none`;
  caret.dataset.docCaret = peer.connId;
  caret.setAttribute('aria-hidden', 'true');
  const line = document.createElement('span');
  line.className = 'absolute -left-px top-0 h-[1.2em] w-0.5 bg-[var(--ce-mark)] before:absolute before:-inset-x-1 before:inset-y-0';
  const flag = document.createElement('span');
  flag.dataset.flag = '';
  flag.textContent = peer.name;
  flag.className = [
    'pointer-events-none absolute bottom-full -left-px z-10 hidden max-w-48 truncate rounded-sm border px-1',
    'border-[var(--ce-mark)] bg-[var(--ce-bg)] font-sans text-[11px] font-medium not-italic leading-4 text-[var(--ce-text)]',
    // Named, so that hovering some `group` around the editor does not show every name.
    'group-hover/caret:block group-data-[shown]/caret:block group-data-[below]/caret:top-full',
    'group-data-[below]/caret:bottom-auto group-data-[flip]/caret:left-auto group-data-[flip]/caret:-right-px',
  ].join(' ');
  caret.append(line, flag);
  caret.addEventListener('pointerenter', () => placeFlag(caret, view.dom));
  return caret;
}

export function caretDecorations(state: EditorState, peers: readonly Peer[]): DecorationSet {
  const drawn: Decoration[] = [];
  let carets = 0;
  for (const peer of [...peers].sort((a, b) => b.moved - a.moved)) {
    if (carets === MAX_CARETS) break;
    const place = peer.cursor && placeOf(state, peer.cursor);
    if (!place) continue;
    carets += 1;
    const { anchor, head } = place;
    // What the caret shows of the person is in its key, so a new name or colour draws it anew.
    const shows = JSON.stringify([peer.connId, peer.userId, peer.name]);
    drawn.push(
      Decoration.widget(head, (view) => caretElement(view, peer), {
        // The key keeps the DOM node, and `ignoreSelection` keeps a composition next to it going.
        key: `caret:${shows}`,
        side: 10,
        ignoreSelection: true,
      }),
    );
    if (anchor !== head) {
      const tint = {
        nodeName: 'span',
        class: `${personTone(peer.userId)} bg-[color-mix(in_oklab,var(--ce-bar)_24%,transparent)]`,
        'data-doc-selection': peer.connId,
      };
      const range = [Math.min(anchor, head), Math.max(anchor, head)] as const;
      drawn.push(Decoration.inline(...range, tint, { key: `selection:${shows}` }));
    }
  }
  return DecorationSet.create(state.doc, drawn);
}

/** Whether two sets show the same, so the editor is not told of a change that is none. */
export function sameDrawing(a: DecorationSet, b: DecorationSet): boolean {
  const read = (set: DecorationSet) =>
    set.find().map((one) => `${one.from} ${one.to} ${one.spec.key as string}`).sort().join();
  return read(a) === read(b);
}

/** Brings the caret of a person into view, also one that is not among those drawn. */
export function scrollToCaret(view: EditorView, peer: Peer): void {
  const drawn = [...view.dom.querySelectorAll<HTMLElement>('[data-doc-caret]')];
  let target: Element | null = drawn.find((one) => one.dataset.docCaret === peer.connId) ?? null;
  const place = !target && peer.cursor ? placeOf(view.state, peer.cursor) : null;
  if (place) {
    const { node } = view.domAtPos(place.head);
    target = node instanceof Element ? node : node.parentElement;
  }
  target?.scrollIntoView({ block: 'center' });
}
