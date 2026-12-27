// Clears away the format marks of the open text that say nothing. Formatting piece by piece leaves
// them, and Yjs deletes them with the next change of that text, whatever that one is.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { TEXT_ORIGIN } from './textSteps';

/** Marks that one update deletes at most. */
const MOST = 1_000;

/** Undo does not follow it, and it is not that of what arrives, so the clearing is still sent. */
const CLEARED: unknown = { name: 'idle marks' };

/** In the order in which they can go one by one without a change of the look. */
export function idleMarks(text: Y.XmlText): Y.Item[] {
  const idle: Y.Item[] = [];
  const holds = new Map<string, string>();
  let between: Y.Item[] = [];
  const letters = () => {
    const last = new Map(between.map((item) => [(item.content as Y.ContentFormat).key, item]));
    idle.push(...between.filter((item) => last.get((item.content as Y.ContentFormat).key) !== item));
    for (const [key, item] of last) {
      const value = JSON.stringify((item.content as Y.ContentFormat).value);
      if (value === (holds.get(key) ?? 'null')) idle.push(item);
      else holds.set(key, value);
    }
    between = [];
  };
  for (let item = text._start; item; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentFormat) between.push(item);
    else if (between.length > 0) letters();
  }
  letters();
  return idle;
}

const textsIn = (body: Y.XmlFragment): Y.XmlText[] =>
  body.toArray().flatMap((paragraph) => (paragraph instanceof Y.XmlElement ? paragraph.toArray().filter((child) => child instanceof Y.XmlText) : []));

/**
 * After each change of this person, with the origin of the text: undo of that change has to bring
 * back a mark of an older step that the clearing took. Before the next one, what has come since, by
 * another person or an undo, with an origin that undo does not follow: those marks said nothing
 * before the change, so taking it back has none of them to write.
 */
export function tidyMarks(body: Y.XmlFragment): Extension[] {
  // `null`: any of them.
  let touched: Set<Y.XmlText> | null = null;
  const watch: Parameters<Y.XmlFragment['observeDeep']>[0] = (events) => {
    for (const { target } of events) {
      if (target instanceof Y.XmlText) touched?.add(target);
      else touched = null;
    }
  };

  const tidy = (view: EditorView, origin: unknown) => {
    if (view.composing || !view.editable) return;
    const idle = [...(touched ?? textsIn(body))].filter((text) => !text._item?.deleted).flatMap(idleMarks);
    const binding = ySyncPluginKey.getState(view.state)!.binding;
    const clear = () => {
      for (let from = 0; from < idle.length; from += MOST) {
        body.doc!.transact((transaction) => idle.slice(from, from + MOST).forEach((item) => item.delete(transaction)), origin);
      }
    };
    // The editor shows the same after it, so it is not told.
    binding.mux(clear, clear);
    touched = new Set();
  };
  const update = (origin: unknown) => (view: EditorView, before: EditorState) => {
    if (view.state.doc !== before.doc && !ySyncPluginKey.getState(view.state)!.isChangeOrigin) tidy(view, origin);
  };

  return [
    Extension.create({
      name: 'tidyBefore',
      // Before the binding, which writes the change.
      priority: 1001,
      addProseMirrorPlugins: () => [
        new Plugin({
          key: new PluginKey('tidyBefore'),
          props: { handleDOMEvents: { compositionstart: (view) => void tidy(view, CLEARED) } },
          view() {
            body.observeDeep(watch);
            return { update: update(CLEARED), destroy: () => body.unobserveDeep(watch) };
          },
        }),
      ],
    }),
    Extension.create({
      name: 'tidyAfter',
      priority: 1,
      addProseMirrorPlugins: () => [new Plugin({ key: new PluginKey('tidyAfter'), view: () => ({ update: update(TEXT_ORIGIN) }) })],
    }),
  ];
}
