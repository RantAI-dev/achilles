// Clears away the format marks of the open text that say nothing. Formatting piece by piece leaves
// them, and Yjs deletes them with the next change of that text, whatever that one is.
import { Extension } from '@tiptap/core';
import { Plugin, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { TEXT_ORIGIN } from './textSteps';

/** Marks that one update deletes at most. */
const MOST = 1_000;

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
 * Before each change of this person, as what arrived may have left some, and after it. Not after an
 * undo: what is there then goes before the next change. The clearing is written with the origin of
 * the text and so belongs to the step of the change beside it: undo has to bring back a mark of an
 * older step that it took.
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

  const tidy = (view: EditorView) => {
    if (view.composing || !view.editable) return;
    const idle = [...(touched ?? textsIn(body))].filter((text) => !text._item?.deleted).flatMap(idleMarks);
    const binding = ySyncPluginKey.getState(view.state)!.binding;
    const clear = () => {
      for (let from = 0; from < idle.length; from += MOST) {
        body.doc!.transact((transaction) => idle.slice(from, from + MOST).forEach((item) => item.delete(transaction)), TEXT_ORIGIN);
      }
    };
    // The editor shows the same after it, so it is not told.
    binding.mux(clear, clear);
    touched = new Set();
  };
  const update = (view: EditorView, before: EditorState) => {
    if (view.state.doc !== before.doc && !ySyncPluginKey.getState(view.state)!.isChangeOrigin) tidy(view);
  };

  return [
    Extension.create({
      name: 'tidyBefore',
      // Before the binding, which writes the change.
      priority: 1001,
      addProseMirrorPlugins: () => [
        new Plugin({
          props: { handleDOMEvents: { compositionstart: (view) => void tidy(view) } },
          view() {
            body.observeDeep(watch);
            return { update, destroy: () => body.unobserveDeep(watch) };
          },
        }),
      ],
    }),
    Extension.create({
      name: 'tidyAfter',
      priority: 1,
      addProseMirrorPlugins: () => [new Plugin({ view: () => ({ update }) })],
    }),
  ];
}
