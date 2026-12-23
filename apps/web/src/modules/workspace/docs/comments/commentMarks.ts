// The underline of the open threads. It is drawn over the text and changes no document.
import { Extension, type Editor, type Extensions } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { TextRange } from './anchors';
import { NEW_DRAFT, type CommentsStore } from './commentsStore';

export interface Mark extends TextRange {
  id: string;
}

interface Marks {
  marks: readonly Mark[];
  selected: string | null;
}

const key = new PluginKey<Marks>('docComments');

const composeRequests = new WeakMap<CommentsStore, () => void>();

/** Who opens the form for a new comment when the key is pressed. Nobody means the key does nothing. */
export function onComposeKey(store: CommentsStore, run: () => void): () => void {
  composeRequests.set(store, run);
  return () => composeRequests.delete(store);
}

const UNDERLINE = 'underline decoration-primary/50 decoration-2 underline-offset-4 cursor-pointer';
const CHOSEN = `${UNDERLINE} bg-primary/10 decoration-primary`;

function draw(doc: Node, { marks, selected }: Marks): DecorationSet {
  const decorations = marks.flatMap(({ id, from, to }) => {
    const attrs = { class: id === selected ? CHOSEN : UNDERLINE, 'data-comment-thread': id };
    const found = [Decoration.inline(from, to, attrs)];
    // An image or a rule holds no text to underline.
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.isBlock && node.isLeaf && pos >= from) found.push(Decoration.node(pos, pos + node.nodeSize, attrs));
    });
    return found;
  });
  return DecorationSet.create(doc, decorations);
}

const same = (a: Marks, b: Marks) =>
  a.selected === b.selected &&
  a.marks.length === b.marks.length &&
  a.marks.every((mark, i) => mark.id === b.marks[i].id && mark.from === b.marks[i].from && mark.to === b.marks[i].to);

export function showMarks(view: EditorView, next: Marks): void {
  const now = key.getState(view.state);
  if (now && !same(now, next)) view.dispatch(view.state.tr.setMeta(key, next));
}

/** The innermost thread at `pos`; a second choice there takes the next one out. */
function threadAt(marks: readonly Mark[], pos: number, chosen: string | undefined): string | null {
  const here = marks
    // The comment still being written has a mark too, and no thread behind it.
    .filter((mark) => mark.id !== NEW_DRAFT && mark.from <= pos && pos <= mark.to)
    .sort((a, b) => a.to - a.from - (b.to - b.from));
  if (here.length === 0) return null;
  return here[(here.findIndex((mark) => mark.id === chosen) + 1) % here.length].id;
}

export function commentMarks(store: CommentsStore): Extensions {
  return [
    Extension.create({
      name: 'docComments',
      addProseMirrorPlugins: () => [
        new Plugin<Marks>({
          key,
          state: {
            init: () => ({ marks: [], selected: null }),
            apply(tr, value) {
              const set = tr.getMeta(key) as Marks | undefined;
              if (set) return set;
              if (!tr.docChanged) return value;
              const marks = value.marks
                .map(({ id, from, to }) => ({ id, from: tr.mapping.map(from, 1), to: tr.mapping.map(to, -1) }))
                .filter((mark) => mark.from < mark.to);
              return { ...value, marks };
            },
          },
          props: {
            decorations: (state) => draw(state.doc, key.getState(state)!),
            handleClick(view, pos) {
              const { selected, select } = store.getState();
              const id = threadAt(key.getState(view.state)!.marks, pos, selected?.id);
              if (id !== null) select(id, 'text');
              else if (selected?.from === 'text') select(null);
              return false;
            },
            // A commenter's text is read-only, and ProseMirror gives such a view no `handleKeyDown`.
            handleDOMEvents: {
              keydown(view, event) {
                const pressed = event.code === 'KeyM' && event.altKey && (event.ctrlKey || event.metaKey);
                const run = composeRequests.get(store);
                if (!pressed || event.shiftKey || view.composing || !run) return false;
                event.preventDefault();
                run();
                return true;
              },
            },
          },
        }),
      ],
    }),
  ];
}

/** Brings the text of a thread into view. A resolved one has no underline to look for. */
export function scrollToText(editor: Editor, threadId: string, range: TextRange): void {
  if (editor.isDestroyed) return;
  const { view } = editor;
  const node = view.dom.querySelector(`[data-comment-thread="${CSS.escape(threadId)}"]`) ?? view.domAtPos(range.from + 1).node;
  const element = node instanceof Element ? node : node.parentElement;
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  element?.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
}
