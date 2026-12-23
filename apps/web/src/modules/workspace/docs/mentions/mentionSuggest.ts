// The `@` in the text: what is being typed, the keys while the list is open, and putting a person in.
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { mentionAt } from './mentionAt';

export interface Suggestion {
  /** The `@`. */
  from: number;
  /** The caret. */
  to: number;
  query: string;
}

interface Suggesting {
  open: Suggestion | null;
  /** An `@` closed by Escape stays closed. */
  closed: number | null;
}

type Meta = { close: true } | { look: true };

export const suggestKey = new PluginKey<Suggesting>('docMentions');

/** Who takes the keys while a list is shown. */
export const listKeys = new WeakMap<Editor, (event: KeyboardEvent) => boolean>();

function typedAt(state: EditorState): Suggestion | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  if ($from.marks().some((mark) => mark.type.spec.code)) return null;
  // A line break ends a word as a space does; a mention or an image does not.
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, (node) =>
    node.type.name === 'hardBreak' ? '\n' : '\ufffc',
  );
  const typed = mentionAt(before);
  return typed && { from: $from.start() + typed.start, to: $from.pos, query: typed.query };
}

/** Text this person typed: a paste, a drop, an undo or somebody else's change opens no list. */
const typedHere = (tr: Transaction) =>
  tr.docChanged && !tr.getMeta(ySyncPluginKey) && !tr.getMeta('paste') && !['paste', 'drop'].includes(tr.getMeta('uiEvent'));

export const MentionSuggest = Extension.create({
  name: 'docMentions',
  // Its keys come before those of lists and tables.
  priority: 1001,

  addProseMirrorPlugins() {
    const { editor } = this;
    const busy = () => editor.view.composing;
    return [
      new Plugin<Suggesting>({
        key: suggestKey,
        state: {
          init: () => ({ open: null, closed: null }),
          apply(tr, value, _old, state) {
            const meta = tr.getMeta(suggestKey) as Meta | undefined;
            if (meta && 'close' in meta) return { open: null, closed: value.open?.from ?? value.closed };
            if (!meta && !tr.docChanged && !tr.selectionSet) return value;
            const closed = value.closed === null ? null : tr.mapping.map(value.closed);
            const found = typedAt(state);
            // An input method that composes opens nothing.
            const opens = meta !== undefined || (typedHere(tr) && !busy());
            const open = found && found.from !== closed && (value.open !== null || opens) ? found : null;
            return { open, closed: found?.from === closed ? closed : null };
          },
        },
        props: {
          handleDOMEvents: {
            // Here and not `handleKeyDown`: the screen's own Tab handling answers at this level.
            keydown(view, event) {
              if (!suggestKey.getState(view.state)?.open) return false;
              if (view.composing || event.isComposing || event.keyCode === 229) return false;
              if (!listKeys.get(editor)?.(event)) return false;
              event.preventDefault();
              return true;
            },
            compositionend(view) {
              // ProseMirror ends its own composition a moment later.
              setTimeout(() => {
                if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(suggestKey, { look: true }));
              }, 50);
              return false;
            },
          },
        },
      }),
    ];
  },
});

export function closeSuggestion(editor: Editor): void {
  editor.view.dispatch(editor.state.tr.setMeta(suggestKey, { close: true }));
}

function mentionElements(node: Y.XmlFragment): Y.XmlElement[] {
  return (node.toArray() as Y.XmlElement[]).flatMap((child) => {
    if (child.nodeName === 'mention') return [child];
    return 'nodeName' in child ? mentionElements(child) : [];
  });
}

const sharedRoot = (editor: Editor) => ySyncPluginKey.getState(editor.state)!.type as Y.XmlFragment;

/** Puts the person where the `@name` stands, and says which shared element holds them. */
export function insertMention(
  editor: Editor,
  { from, to }: Suggestion,
  person: { id: string; displayName: string },
): Y.XmlElement | null {
  const before = new Set(mentionElements(sharedRoot(editor)));
  editor
    .chain()
    .focus()
    .insertContentAt({ from, to }, [
      { type: 'mention', attrs: { id: person.id, label: person.displayName } },
      { type: 'text', text: ' ' },
    ])
    .run();
  return mentionElements(sharedRoot(editor)).find((element) => !before.has(element)) ?? null;
}

/**
 * Whether the person is still named by what was put in. A paragraph split before a mention writes it
 * anew, so a later mention of the same person by this browser counts too.
 */
export function stillNamed(doc: Y.Doc, element: Y.XmlElement): boolean {
  const item = element._item;
  if (!item) return false;
  if (!item.deleted) return true;
  const id = element.getAttribute('id');
  return mentionElements(doc.getXmlFragment('default')).some(
    (other) =>
      other.getAttribute('id') === id && other._item?.id.client === doc.clientID && other._item.id.clock > item.id.clock,
  );
}
