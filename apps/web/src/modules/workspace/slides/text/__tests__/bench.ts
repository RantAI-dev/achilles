// What the tests of the text editor share: a deck of plain data, its reader, an undo over all its
// boxes, and an open text.
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
export { compose, openDom, pasteText, textNode, type, unchanged, wait, written as snapshot } from '../../../docs/editor/__tests__/helpers';
import type { BodyPlace } from '../../model/deckModel';
import { createDeckReader } from '../../model/reader';
import { layout, master, slide, text } from '../../model/__tests__/cases';
import { docOf, type DocData, type ParagraphData } from '../../model/__tests__/docOf';
import { MAX_UNITS, storedUnits } from '../bodyLimits';
import { cleanBodyAttrs } from '../bodyRules';
import { openText, type OpenText, type OpenTextOptions } from '../openText';
import type { Placed, TextModel } from '../textModel';
import { TEXT_ORIGIN } from '../textSteps';
import { allKnown } from '../unknown';

/** What another part of the screen writes with. */
export const SCREEN = 'the screen';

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
  const model: TextModel = {
    page: reader.page, body: reader.body, textRules: reader.textRules, subscribe: reader.subscribe,
    history: { undo: () => undo.undo(), redo: () => undo.redo(), cut: () => undo.stopCapturing(), manager: undo },
    actions: {
      place(page, changes: ReadonlyMap<string, Placed>) {
        calls.push(['place', page, [...changes]]);
        doc.transact(() => {
          for (const [id, { frame }] of changes) elementsOf(doc, page).get(id)!.set('frame', frame);
        }, SCREEN);
      },
      format(page, ids, { fit }) {
        calls.push(['format', page, ids, { fit }]);
        doc.transact(() => ids.forEach((id) => elementsOf(doc, page).get(id)!.set('fit', fit)), SCREEN);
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

export const editorIn = (root: Element): Editor => (root.querySelector('.ProseMirror') as HTMLElement & { editor: Editor }).editor;

/** A change of somebody else, applied the way the session applies it. */
export function fromOther(doc: Y.Doc, change: (doc: Y.Doc) => void): void {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(other);
  other.transact(() => change(other));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, before), 'server');
}

/**
 * At how many separate places of a body each update of this person writes something new, undo and
 * redo included. Between the same two letters is one place.
 */
export function followPlaces(doc: Y.Doc, element = 'a'): number[] {
  const seen: number[] = [];
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    if (transaction.origin === 'server') return;
    let places = 0;
    for (const text of bodyIn(doc, element).toArray().flatMap((paragraph) => (paragraph as Y.XmlElement).toArray())) {
      if (!(text instanceof Y.XmlText)) continue;
      let within = false;
      for (let item = text._start; item; item = item.right) {
        if (item.deleted) continue;
        const made = item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0);
        if (made && !within) places += 1;
        // Marks that stand there already do not part two new ones.
        within = made || (within && item.content instanceof Y.ContentFormat);
      }
    }
    seen.push(places);
  });
  return seen;
}

export const elementsOf = (doc: Y.Doc, page = 's') => (doc.getMap('pages').get(page) as Y.Map<unknown>).get('elements') as Y.Map<Y.Map<unknown>>;
export const bodyIn = (doc: Y.Doc, element = 'a') => elementsOf(doc).get(element)!.get('body') as Y.XmlFragment;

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

const SIGNS: Record<string, string> = { hardBreak: '|', slideNumber: '#' };
/** The body as text, a paragraph a line; a break is `|` and a slide number `#`. */
export const words = (body: Y.XmlFragment): string[] => stored(body).map(({ runs }) => runs.map(([insert]) => SIGNS[insert as string] ?? insert).join(''));

/** Whether the server would take the body as it is. */
export function allowed(body: Y.XmlFragment): boolean {
  return (
    allKnown(body) &&
    storedUnits(body) <= MAX_UNITS &&
    body.length > 0 &&
    stored(body).every(
      ({ attrs, runs }) =>
        cleanBodyAttrs('paragraph', attrs) === attrs &&
        runs.every(([, marks]) => Object.entries(marks as Record<string, Record<string, unknown>>).every(([name, value]) => cleanBodyAttrs(name, value) === value)),
    )
  );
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
