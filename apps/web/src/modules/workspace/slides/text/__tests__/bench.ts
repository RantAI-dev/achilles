// What the tests of the text editor share: a deck of plain data, its reader, an undo over all its
// boxes, and an open text.
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import { attachDom } from '../../../../../test/dom';
import type { BodyPlace } from '../../model/deckModel';
import { createDeckReader } from '../../model/reader';
import { layout, master, slide, text } from '../../model/__tests__/cases';
import { docOf, elementOf, type DocData, type ParagraphData } from '../../model/__tests__/docOf';
import { cleanBodyAttrs } from '../bodyRules';
import { openText, type OpenText, type OpenTextOptions } from '../openText';
import type { Placed, TextModel } from '../textModel';
import { TEXT_ORIGIN } from '../textSteps';
import { allKnown } from '../unknown';

/** What another part of the screen writes with. */
export const SCREEN = 'the screen';

export function openDom(): void {
  attachDom();
  // happy-dom has no `Selection.modify`, which ProseMirror calls to place a caret.
  const selection = Object.getPrototypeOf(document.getSelection()) as { modify?: () => void };
  selection.modify ??= () => {};
}

export const BOX: BodyPlace = { page: 's', element: 'a' };

/** A slide `s` with a text box `a` that holds `body`, and an empty box `b`. */
export const deckOf = (body: ParagraphData[] = [{}], more: Record<string, unknown> = {}, masters: Record<string, unknown> = {}): DocData => ({
  pages: {
    m: { ...master, ...masters },
    l: layout,
    s: { ...slide, elements: { a: text(null, { pos: 'A', body, ...more }), b: text(null, { pos: 'B' }) } },
  },
});

export interface Bench {
  doc: Y.Doc;
  model: TextModel;
  undo: Y.UndoManager;
  /** Every call of `place` and `format`. */
  calls: unknown[][];
}

/** The document as it arrives from the server: none of its items are this client's. */
export function benchOf(data: DocData | Y.Doc): Bench {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(data instanceof Y.Doc ? data : docOf(data)), 'server');
  const reader = createDeckReader(doc, { textOrigin: TEXT_ORIGIN });
  const undo = new Y.UndoManager(doc.getMap('pages'), { trackedOrigins: new Set([TEXT_ORIGIN, SCREEN]) });
  const calls: unknown[][] = [];
  const element = (page: string, id: string) =>
    ((doc.getMap('pages').get(page) as Y.Map<unknown>).get('elements') as Y.Map<Y.Map<unknown>>).get(id)!;
  const model: TextModel = {
    page: (id) => reader.page(id),
    body: (place) => reader.body(place),
    textRules: (place) => reader.textRules(place),
    subscribe: (run) => reader.subscribe(run),
    history: { undo: () => undo.undo(), redo: () => undo.redo(), cut: () => undo.stopCapturing() },
    actions: {
      place(page, changes: ReadonlyMap<string, Placed>) {
        calls.push(['place', page, [...changes]]);
        doc.transact(() => {
          for (const [id, { frame, rot }] of changes) {
            element(page, id).set('frame', frame);
            element(page, id).set('rot', rot);
          }
        }, SCREEN);
      },
      format(page, ids, { fit }) {
        calls.push(['format', page, ids, { fit }]);
        doc.transact(() => ids.forEach((id) => element(page, id).set('fit', fit)), SCREEN);
      },
    },
  };
  return { doc, model, undo, calls };
}

export function open(bench: Bench, place: BodyPlace = BOX, more: Partial<OpenTextOptions> = {}): OpenText {
  const element = document.createElement('div');
  document.body.append(element);
  return openText({ model: bench.model, place, body: bench.model.body(place)!, element, editable: true, label: 'Text box', ...more });
}

/** A change of somebody else, applied the way the session applies it. */
export function fromOther(doc: Y.Doc, change: (doc: Y.Doc) => void): void {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(other);
  other.transact(() => change(other));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, before), 'server');
}

export const elementsOf = (doc: Y.Doc, page = 's') => (doc.getMap('pages').get(page) as Y.Map<unknown>).get('elements') as Y.Map<Y.Map<unknown>>;
export const bodyIn = (doc: Y.Doc, element = 'a') => elementsOf(doc).get(element)!.get('body') as Y.XmlFragment;
export { elementOf };

/** The body as text, a paragraph a line; a break is `|` and a slide number `#`. */
export const words = (body: Y.XmlFragment): string[] =>
  body.toArray().map((paragraph) =>
    (paragraph as Y.XmlElement)
      .toArray()
      .map((child) => (child instanceof Y.XmlText ? (child.toDelta() as { insert: string }[]).map(({ insert }) => insert).join('') : (child as Y.XmlElement).nodeName === 'hardBreak' ? '|' : '#'))
      .join(''),
  );

/** Attributes of each paragraph and the runs of its text with their marks, as they are stored. */
export const stored = (body: Y.XmlFragment) =>
  body.toArray().map((paragraph) => ({
    attrs: (paragraph as Y.XmlElement).getAttributes() as Record<string, unknown>,
    runs: (paragraph as Y.XmlElement).toArray().flatMap((child) =>
      child instanceof Y.XmlText
        ? (child.toDelta() as { insert: string; attributes?: Record<string, unknown> }[]).map(({ insert, attributes }) => [insert, attributes ?? {}])
        : [[(child as Y.XmlElement).nodeName, {}]],
    ),
  }));

/** Whether the server would take the body as it is. */
export function allowed(body: Y.XmlFragment): boolean {
  return (
    allKnown(body) &&
    body.length > 0 &&
    stored(body).every(
      ({ attrs, runs }) =>
        cleanBodyAttrs('paragraph', attrs) === attrs &&
        runs.every(([, marks]) => Object.entries(marks as Record<string, Record<string, unknown>>).every(([name, value]) => cleanBodyAttrs(name, value) === value)),
    )
  );
}

export const snapshot = (doc: Y.Doc) => Y.snapshot(doc);
export const unchanged = (doc: Y.Doc, before: Y.Snapshot) => Y.equalSnapshots(before, Y.snapshot(doc));

/** Types as a keyboard does. */
export function type(editor: Editor, value: string): void {
  for (const char of value) {
    const { view } = editor;
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(char, from, to);
    if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, char, insert))) view.dispatch(insert());
  }
}

/** Whether the editor took the key. */
export function press(editor: Editor, key: string, held: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...held });
  return !!editor.view.someProp('handleKeyDown', (handle) => handle(editor.view, event));
}
export const ctrl = (editor: Editor, key: string, shiftKey = false) => press(editor, shiftKey ? key.toUpperCase() : key, { ctrlKey: true, shiftKey, keyCode: key.toUpperCase().charCodeAt(0) });

/** Selects from `from` to `to` characters into paragraph `at`, or puts the caret there. */
export function select(editor: Editor, at: number, from = 0, to = from, last = at): void {
  const start = (index: number) => {
    let pos = 1;
    for (let i = 0; i < index; i += 1) pos += editor.state.doc.child(i).nodeSize;
    return pos;
  };
  editor.commands.setTextSelection({ from: start(at) + from, to: start(last) + to });
}
export const end = (editor: Editor, at = editor.state.doc.childCount - 1) => select(editor, at, editor.state.doc.child(at).content.size);

export function pasteText(editor: Editor, value: string, html?: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', value);
  if (html) clipboardData.setData('text/html', html);
  editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}
