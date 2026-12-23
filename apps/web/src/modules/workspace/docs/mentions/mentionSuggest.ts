// The `@` in the text: what is being typed, and putting a person in.
import type { Editor } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { createSuggest, type Suggestion } from '../suggest/suggest';
import { mentionAt } from './mentionAt';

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

export const mentionSuggest = createSuggest({ name: 'docMentions', find: typedAt });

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
 * Whether the person is still named by what was put in. A split before a mention or a quote around it
 * writes it anew, so a later mention of the same person by this browser counts too.
 */
export function stillNamed(doc: Y.Doc, element: Y.XmlElement, userId: string): boolean {
  const item = element._item;
  if (!item) return false;
  if (!item.deleted) return true;
  return mentionElements(doc.getXmlFragment('default')).some(
    (other) =>
      other.getAttribute('id') === userId && other._item?.id.client === doc.clientID && other._item.id.clock > item.id.clock,
  );
}
