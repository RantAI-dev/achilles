// Undo and redo never take a count past its limit of docs/slides.md: the step is not done, stays
// where it is, and the caller learns which limit it was.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createHistory, type History } from '../history';
import { bodyUnits } from '../text';
import { box, layout, master, slide, text } from './cases';
import { checkUpdate } from './checkUpdate';
import { copyOf, docOf, elementOf, pageOf, paragraphOf, type DocData, type Value } from './docOf';
import { seeded } from './random';

type Shared = Y.Map<unknown>;
const TEXT = 'text';
const blank = (count: number) => Array.from({ length: count }, () => ({}));

const deck = (elements: Record<string, Value> = { t: text(null) }, more: DocData['pages'] = {}): DocData => ({
  pages: { m: master, l: layout, s: { ...slide, elements }, ...more },
});

const pagesOf = (doc: Y.Doc) => doc.getMap<Shared>('pages');
const elementsOf = (doc: Y.Doc) => pagesOf(doc).get('s')!.get('elements') as Y.Map<Shared>;
const bodyIn = (doc: Y.Doc) => elementsOf(doc).get('t')!.get('body') as Y.XmlFragment;

function write(body: () => Y.XmlFragment, doc: Y.Doc, length: number, at = 0): void {
  doc.transact(() => {
    const paragraph = body().get(at) as Y.XmlElement;
    if (paragraph.length === 0) paragraph.insert(0, [new Y.XmlText()]);
    const held = paragraph.get(paragraph.length - 1) as Y.XmlText;
    held.insert(held.length, 'x'.repeat(length));
  }, TEXT);
}

/** Takes `length` letters from the front of the first paragraph. */
function erase(body: () => Y.XmlFragment, doc: Y.Doc, length: number): void {
  doc.transact(() => {
    let left = length;
    for (const held of (body().get(0) as Y.XmlElement).toArray() as Y.XmlText[]) {
      const some = Math.min(left, held.length);
      held.delete(0, some);
      left -= some;
    }
  }, TEXT);
}

/** A second person on the same document, and the way both learn all there is. */
function other(doc: Y.Doc) {
  const second = copyOf(doc);
  const exchange = () => {
    Y.applyUpdate(second, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(second)));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(second, Y.encodeStateVector(doc)));
  };
  return { second, exchange };
}

/** The press is refused, nothing is written for anyone to send, and the step is still there. */
function refused(doc: Y.Doc, history: History, kind: 'undo' | 'redo', limit: string): void {
  const sent: Uint8Array[] = [];
  const note = (update: Uint8Array) => void sent.push(update);
  const before = Y.encodeStateAsUpdate(doc);
  let heard = 0;
  const stop = history.subscribe(() => void (heard += 1));
  doc.on('update', note);
  expect(history[kind]()).toEqual({ refused: limit } as never);
  doc.off('update', note);
  stop();
  expect(heard).toBe(0);
  expect([sent.length, Buffer.from(Y.encodeStateAsUpdate(doc)).equals(Buffer.from(before))]).toEqual([0, true]);
  expect(kind === 'undo' ? history.canUndo : history.canRedo).toBe(true);
}

const PLACES: [string, Record<string, Value>, (doc: Y.Doc) => Y.XmlFragment][] = [
  ['a box', text(null), bodyIn],
  [
    'a table cell',
    { kind: 'table', pos: 'V', frame: [0, 0, 9, 9], rows: { r: { pos: 'V', size: 9 } }, cols: { c: { pos: 'V', size: 9 } }, cells: { 'r:c:n': {} } },
    (doc) => (elementsOf(doc).get('t')!.get('cells') as Y.Map<Shared>).get('r:c:n')!.get('body') as Y.XmlFragment,
  ],
  ['the notes', text(null), (doc) => pagesOf(doc).get('s')!.get('notes') as Y.XmlFragment],
];

describe('the trial of a step near a limit', () => {
  for (const kind of ['undo', 'redo'] as const) {
    test(`${kind}: one over the limit keeps the step, one that throws costs it and no older one`, () => {
      const doc = docOf(deck());
      const body = () => bodyIn(doc);
      const page = pagesOf(doc).get('s')!;
      if (kind === 'undo') write(body, doc, 20_000);
      const history = createHistory(doc, TEXT);
      const rename = () => history.step(() => doc.transact(() => page.set('name', 'Budget'), history.origin));
      if (kind === 'undo') {
        rename();
        erase(body, doc, 20_000);
      } else {
        write(body, doc, 20_000);
        history.cut();
        rename();
        history.undo();
        history.undo();
      }
      const { second, exchange } = other(doc);
      write(() => bodyIn(second), second, 30_000);
      exchange();
      const name = page.get('name');
      refused(doc, history, kind, 'text');

      const real = Y.UndoManager.prototype[kind];
      // As Yjs throws (https://github.com/yjs/yjs/issues/858), and on the copy only.
      Y.UndoManager.prototype[kind] = function (this: Y.UndoManager) {
        if (this.doc === doc) return real.call(this);
        return this.doc.transact(() => {
          this[`${kind}Stack`].pop();
          throw new TypeError('collected');
        }, this);
      };
      let heard = 0;
      history.subscribe(() => void (heard += 1));
      try {
        expect(() => history[kind]()).toThrow('collected');
      } finally {
        Y.UndoManager.prototype[kind] = real;
      }
      expect([bodyUnits(body()), page.get('name'), heard]).toEqual([30_000, name, 1]);
      expect(history[kind]()).toBe(true);
      expect(page.get('name')).toBe(kind === 'undo' ? undefined : 'Budget');
      expect(kind === 'undo' ? history.canUndo : history.canRedo).toBe(false);
    });
  }
});

describe('letters of a body', () => {
  for (const [name, element, find] of PLACES) {
    test(`in ${name}: undo waits until there is room again`, () => {
      const doc = docOf(deck({ t: element }));
      const body = () => find(doc);
      write(body, doc, 20_000);
      const history = createHistory(doc, TEXT);
      erase(body, doc, 20_000);
      const { second, exchange } = other(doc);
      write(() => find(second), second, 30_000);
      exchange();
      refused(doc, history, 'undo', 'text');
      expect([bodyUnits(body()), history.canRedo]).toEqual([30_000, false]);
      erase(() => find(second), second, 25_000);
      exchange();
      expect(history.undo()).toBe(true);
      expect(bodyUnits(body())).toBe(25_000);
      history.destroy();
    });
  }

  test('redo waits in the same way', () => {
    const doc = docOf(deck());
    const body = () => bodyIn(doc);
    const history = createHistory(doc, TEXT);
    write(body, doc, 20_000);
    expect(history.undo()).toBe(true);
    const { second, exchange } = other(doc);
    write(() => bodyIn(second), second, 30_000);
    exchange();
    refused(doc, history, 'redo', 'text');
    erase(() => bodyIn(second), second, 25_000);
    exchange();
    expect(history.redo()).toBe(true);
    expect(bodyUnits(body())).toBe(25_000);
  });

  test('what an undo takes away is counted against what it brings back', () => {
    const doc = docOf(deck());
    const body = () => bodyIn(doc);
    write(body, doc, 20_000);
    const history = createHistory(doc, TEXT);
    // One step writes the body anew, the next empties it, and undo of that brings a copy back.
    doc.transact(() => {
      erase(body, doc, 20_000);
      write(body, doc, 20_000);
    }, TEXT);
    history.cut();
    erase(body, doc, 20_000);
    expect(history.undo()).toBe(true);
    const { second, exchange } = other(doc);
    write(() => bodyIn(second), second, 5000);
    exchange();
    expect(history.undo()).toBe(true);
    expect(bodyUnits(body())).toBe(25_000);
  });

  test('a body that is past the limit already may stay as it is or fall', () => {
    const doc = docOf(deck());
    const body = () => bodyIn(doc);
    write(body, doc, 10);
    const history = createHistory(doc, TEXT);
    doc.transact(() => {
      erase(body, doc, 10);
      write(body, doc, 10);
    }, TEXT);
    history.cut();
    write(body, doc, 10);
    history.cut();
    const { second, exchange } = other(doc);
    write(() => bodyIn(second), second, 40_000);
    exchange();
    expect(history.undo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(bodyUnits(body())).toBe(40_010);
  });
});

describe('paragraphs of a body', () => {
  const setUp = () => {
    const doc = docOf(deck({ t: text(null, { body: blank(600) }) }));
    const history = createHistory(doc, TEXT);
    const { second, exchange } = other(doc);
    const add = (on: Y.Doc, count: number) => bodyIn(on).insert(bodyIn(on).length, Array.from({ length: count }, () => paragraphOf({})));
    return { doc, history, second, exchange, add };
  };

  test('undo waits until there is room again', () => {
    const { doc, history, second, exchange, add } = setUp();
    doc.transact(() => bodyIn(doc).delete(1, 599), TEXT);
    exchange();
    add(second, 600);
    exchange();
    refused(doc, history, 'undo', 'text');
    bodyIn(second).delete(1, 300);
    exchange();
    expect(history.undo()).toBe(true);
    expect(bodyIn(doc).length).toBe(900);
  });

  test('redo waits in the same way', () => {
    const { doc, history, second, exchange, add } = setUp();
    doc.transact(() => add(doc, 300), TEXT);
    expect(history.undo()).toBe(true);
    exchange();
    add(second, 200);
    exchange();
    refused(doc, history, 'redo', 'text');
  });
});

describe('a step of several transactions', () => {
  test('is checked whole before the first one is taken back', () => {
    const doc = docOf(deck());
    const body = () => bodyIn(doc);
    write(body, doc, 20_000);
    const history = createHistory(doc, TEXT);
    const page = pagesOf(doc).get('s')!;
    // The text goes first, so it comes back last.
    history.step(() => {
      for (const run of [() => erase(body, doc, 20_000), () => page.set('name', 'One'), () => page.set('hidden', true)]) {
        history.cut();
        doc.transact(run, history.origin);
      }
    });
    const { second, exchange } = other(doc);
    write(() => bodyIn(second), second, 30_000);
    exchange();
    refused(doc, history, 'undo', 'text');
    expect([page.get('name'), page.get('hidden')]).toEqual(['One', true]);
    erase(() => bodyIn(second), second, 25_000);
    exchange();
    expect(history.undo()).toBe(true);
    expect([page.get('name'), page.get('hidden'), bodyUnits(body())]).toEqual([undefined, undefined, 25_000]);
  });
});

describe('things that are not deleted', () => {
  const many = (count: number, make: (at: number) => Value) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`n${at}`, make(at)]));
  const table = { kind: 'table', pos: 'V', frame: [0, 0, 9, 9], rows: many(75, () => ({ pos: 'V', size: 9 })), cols: many(75, () => ({ pos: 'V', size: 9 })), cells: {} };
  const tracks = (doc: Y.Doc, key: string) => elementsOf(doc).get('t')!.get(key) as Y.Map<Shared>;
  const CASES: [string, string, DocData, (doc: Y.Doc) => Y.Map<unknown>, (value: Value) => Y.Map<unknown>, Value][] = [
    ['slides', 'slides', deck({}, many(499, () => slide) as DocData['pages']), (doc) => pagesOf(doc), (data) => pageOf(data as never), slide],
    ['elements on a page', 'pageElements', deck(many(500, () => box('V'))), elementsOf, (data) => elementOf(data as never), box('V')],
    ['rows of a table', 'table', deck({ t: table }), (doc) => tracks(doc, 'rows'), (data) => new Y.Map(Object.entries(data as object)), { pos: 'W', size: 9 }],
    ['columns of a table', 'table', deck({ t: table }), (doc) => tracks(doc, 'cols'), (data) => new Y.Map(Object.entries(data as object)), { pos: 'W', size: 9 }],
  ];

  for (const [name, limit, data, things, make, value] of CASES) {
    test(`${name}: what was deleted comes back only where there is room`, () => {
      const doc = docOf(data);
      const history = createHistory(doc, TEXT);
      const first = limit === 'slides' ? 's' : 'n0';
      history.step(() => doc.transact(() => (things(doc).get(first) as Shared).set('deleted', true), history.origin));
      const { second, exchange } = other(doc);
      things(second).set('new', make(value));
      exchange();
      refused(doc, history, 'undo', limit);
      (things(second).get('new') as Shared).set('deleted', true);
      exchange();
      expect(history.undo()).toBe(true);
      expect((things(doc).get(first) as Shared).has('deleted')).toBe(false);
    });
  }
});

describe('the whole document', () => {
  const lean = (doc: Y.Doc) => copyOf(doc);
  const filled = (limit: 'bytes' | 'blocks') => {
    const doc = docOf(deck({ t: text(null, { body: blank(20) }) }));
    write(() => bodyIn(doc), doc, 20_000);
    const history = createHistory(doc, TEXT);
    doc.transact(() => {
      erase(() => bodyIn(doc), doc, 20_000);
      bodyIn(doc).delete(1, 10);
    }, TEXT);
    const { second, exchange } = other(doc);
    if (limit === 'bytes') {
      const size = Y.encodeStateAsUpdate(lean(second)).length;
      second.getMap('images').set('big', { src: 'x'.repeat(16 * 1024 * 1024 - size - 5000), width: 1, height: 1 });
    } else {
      const held = [...lean(second).store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
      // Each put in front of the last, so that no two become one block.
      second.transact(() => {
        for (let at = held; at < 300_000 - 5; at++) second.getArray('filler').insert(0, [at]);
      });
    }
    exchange();
    return { doc, history };
  };

  for (const limit of ['bytes', 'blocks'] as const) {
    test(`${limit}: an undo that would not fit is not done`, () => {
      const { doc, history } = filled(limit);
      refused(doc, history, 'undo', limit);
    }, 30_000);
  }
});

describe('several writers close to the limits', () => {
  function makeChooser(seed: number) {
    const random = seeded(seed);
    return (n: number) => Number(random() % BigInt(Math.max(n, 1)));
  }

  test('no update raises a count past its limit, and some presses are held back', () => {
    const done = { undo: 0, redo: 0 };
    let held = 0;
    for (const seed of [1, 2, 3]) {
      const under = makeChooser(seed);
      const server = docOf(deck({ t: text(null, { body: blank(980) }) }));
      write(() => bodyIn(server), server, 30_000);
      const people = [1, 2, 3].map(() => {
        const doc = copyOf(server);
        const sent: Uint8Array[] = [];
        doc.on('update', (update: Uint8Array, origin: unknown) => void (origin !== 'server' && sent.push(update)));
        return { doc, sent, history: createHistory(doc, TEXT) };
      });
      // Weighted so that the body is mostly full, and deletions are often taken back.
      const DEEDS = ['type', 'type', 'type', 'erase', 'erase', 'split', 'join', 'undo', 'undo', 'undo', 'redo'] as const;
      for (let round = 0; round < 90; round++) {
        const { doc, sent, history } = people[under(people.length)];
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)), 'server');
        const body = () => bodyIn(doc);
        history.cut();
        const what = DEEDS[under(DEEDS.length)];
        const first = body().get(0) as Y.XmlElement;
        const written = (first.toArray() as Y.XmlText[]).reduce((sum, part) => sum + part.length, 0);
        if (what === 'type') {
          const length = Math.min(2000 + under(6000), 32_767 - bodyUnits(body()) - 1);
          if (length > 0) write(body, doc, length);
        } else if (what === 'erase') {
          erase(body, doc, Math.min(written, 2000 + under(6000)));
        } else if (what === 'split') {
          const count = Math.min(1 + under(15), 1000 - body().length);
          if (count > 0) doc.transact(() => body().insert(body().length, Array.from({ length: count }, () => paragraphOf({}))), TEXT);
        } else if (what === 'join') {
          const count = Math.min(1 + under(15), body().length - 1);
          if (count > 0) doc.transact(() => body().delete(1, count), TEXT);
        } else {
          const answer = history[what]();
          if (typeof answer === 'object') held++;
          else if (answer) done[what]++;
        }
        for (const update of sent.splice(0)) {
          expect(checkUpdate(server, update)).toEqual([]);
          Y.applyUpdate(server, update);
        }
      }
    }
    expect([done.undo > 0, done.redo > 0, held > 0]).toStrictEqual([true, true, true]);
  }, 30_000);
});
