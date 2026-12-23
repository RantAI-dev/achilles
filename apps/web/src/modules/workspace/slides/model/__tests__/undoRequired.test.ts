// Undo and redo never leave a required key absent (rule W4), also where two people wrote it at once.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createHistory } from '../history';
import { checkUpdate } from './checkUpdate';
import { box, colors, layout, master, slide, text } from './cases';
import { copyOf, docOf, elementOf, mapOf } from './docOf';

type Shared = Y.Map<unknown>;
const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const DECK = {
  images: { i: [BLOB, 1, 1], j: [BLOB, 2, 2] },
  pages: {
    m: master,
    n: { ...master, pos: 'W' },
    l: layout,
    k: { ...layout, pos: 'W' },
    s: {
      ...slide,
      elements: {
        a: box('A'),
        t: text(['body', 0]),
        p: { kind: 'image', pos: 'W', frame: [0, 0, 1, 1], image: 'i' },
        q: { kind: 'image', pos: 'X', ph: ['picture', 0] },
        g: { kind: 'table', pos: 'Y', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 1 } }, cols: { c: { pos: 'V', size: 1 } }, cells: {} },
      },
    },
  },
};

const at = (doc: Y.Doc, ...path: string[]): Shared =>
  path.reduce((map, key) => map.get(key) as Shared, doc.getMap('pages') as unknown as Shared);
const element = (id: string) => (doc: Y.Doc) => at(doc, 's', 'elements', id);

/** A person over the deck, whose every change of their own is held against the contract. */
function person(doc: Y.Doc, clientID: number) {
  doc.clientID = clientID;
  const history = createHistory(doc, 'text');
  const checked = (run: () => unknown) => {
    const before = copyOf(doc);
    const updates: Uint8Array[] = [];
    const keep = (update: Uint8Array) => void updates.push(update);
    doc.on('update', keep);
    const out = run();
    doc.off('update', keep);
    for (const update of updates) {
      expect(checkUpdate(before, update)).toEqual([]);
      Y.applyUpdate(before, update);
    }
    return out;
  };
  const set = (map: Shared, values: Record<string, unknown>) =>
    checked(() =>
      history.step(() => doc.transact(() => Object.entries(values).forEach(([key, value]) => map.set(key, value)), history.origin)),
    );
  return { doc, history, checked, set, undo: () => checked(history.undo), redo: () => checked(history.redo) };
}

function two() {
  const start = docOf(DECK);
  const [one, other] = [copyOf(start), copyOf(start)];
  const exchange = () => {
    Y.applyUpdate(other, Y.encodeStateAsUpdate(one, Y.encodeStateVector(other)));
    Y.applyUpdate(one, Y.encodeStateAsUpdate(other, Y.encodeStateVector(one)));
  };
  return { people: [person(one, 10), person(other, 20)], exchange };
}

/** `also`: a key each sets beside it, that undo may take back. A row and a column have no name. */
interface Raced { of: (doc: Y.Doc) => Shared; key: string; mine: unknown; theirs: unknown; also?: string }
const REQUIRED: [string, Raced][] = [
  ['pos of a page', { of: (doc) => at(doc, 's'), key: 'pos', mine: 'b', theirs: 'c' }],
  ['parent of a slide', { of: (doc) => at(doc, 's'), key: 'parent', mine: 'k', theirs: 'l' }],
  ['parent of a layout', { of: (doc) => at(doc, 'l'), key: 'parent', mine: 'n', theirs: 'm' }],
  ['colors of a master', { of: (doc) => at(doc, 'm'), key: 'colors', mine: { ...colors, dk1: '#010101' }, theirs: { ...colors, dk1: '#020202' } }],
  ['fonts of a master', { of: (doc) => at(doc, 'm'), key: 'fonts', mine: { major: 'A', minor: 'A' }, theirs: { major: 'B', minor: 'B' } }],
  ['pos of an element', { of: element('a'), key: 'pos', mine: 'b', theirs: 'c' }],
  ['geom of a shape', { of: element('a'), key: 'geom', mine: 'ellipse', theirs: 'star5' }],
  ['frame without a placeholder', { of: element('a'), key: 'frame', mine: [1, 1, 1, 1], theirs: [2, 2, 2, 2] }],
  ['image without a placeholder', { of: element('p'), key: 'image', mine: 'j', theirs: 'i' }],
  ['pos of a row', { of: (doc) => at(doc, 's', 'elements', 'g', 'rows', 'r'), key: 'pos', mine: 'b', theirs: 'c', also: 'deleted' }],
  ['size of a column', { of: (doc) => at(doc, 's', 'elements', 'g', 'cols', 'c'), key: 'size', mine: 7, theirs: 8, also: 'deleted' }],
];

/** Both write `key` at once, and the one whose value is there on both sides afterwards. */
function raced({ of, key, mine, theirs, also = 'name' }: Raced) {
  const { people, exchange } = two();
  people.forEach((one, i) => one.set(of(one.doc), { [key]: [mine, theirs][i], [also]: also === 'name' ? `writer ${i}` : true }));
  exchange();
  const there = of(people[0].doc).get(key);
  const winner = Bun.deepEquals(there, mine) ? people[0] : people[1];
  const read = () => people.map(({ doc }) => of(doc).get(key));
  return { winner, there, read, exchange };
}

describe('two people write one required key at once, and the one who won undoes', () => {
  for (const [name, race] of REQUIRED) {
    test(name, () => {
      const { winner, there, read, exchange } = raced(race);
      winner.undo();
      exchange();
      expect(read()).toEqual([there, there]);
      winner.redo();
      exchange();
      expect(read()).toEqual([there, there]);
    });
  }

  for (const [name, race] of [
    ['frame on a placeholder', { of: element('t'), key: 'frame', mine: [1, 1, 1, 1], theirs: [2, 2, 2, 2] }],
    ['image on a placeholder', { of: element('q'), key: 'image', mine: 'j', theirs: 'i' }],
  ] as [string, Raced][]) {
    test(`${name} may go, and comes back`, () => {
      const { winner, there, read, exchange } = raced(race);
      expect(winner.undo()).toBe(true);
      exchange();
      expect(read()).toEqual([undefined, undefined]);
      expect(winner.redo()).toBe(true);
      exchange();
      expect(read()).toEqual([there, there]);
    });
  }
});

describe('alone, undo still takes the own change back', () => {
  test('a required key gets its old value, and redo the new one', () => {
    const { people } = two();
    const [me] = people;
    const found = element('a')(me.doc);
    me.set(found, { frame: [1, 1, 1, 1], pos: 'b', geom: 'ellipse' });
    me.undo();
    expect([found.get('frame'), found.get('pos'), found.get('geom')]).toEqual([[0, 0, 10, 10], 'A', 'rect']);
    me.redo();
    expect([found.get('frame'), found.get('pos'), found.get('geom')]).toEqual([[1, 1, 1, 1], 'b', 'ellipse']);
  });

  test('a new row and a new box are taken away whole and come back whole, and so does a delete', () => {
    const { people } = two();
    const [me] = people;
    const { doc, history } = me;
    const rows = at(doc, 's', 'elements', 'g', 'rows');
    const elements = at(doc, 's', 'elements');
    const made = [mapOf({ pos: 'b', size: 2, deleted: true }), elementOf({ ...box('b'), deleted: true })];
    me.checked(() => {
      doc.transact(() => {
        rows.set('n', made[0]);
        elements.set('n', made[1]);
      }, 'make');
      history.step(() => doc.transact(() => made.forEach((thing) => thing.delete('deleted')), history.origin));
    });
    const state = () => made.map((thing) => [thing.get('deleted'), thing.get('pos')]);
    me.undo();
    expect(state()).toEqual([[true, 'b'], [true, 'b']]);
    me.redo();
    expect(state()).toEqual([[undefined, 'b'], [undefined, 'b']]);
    me.set(made[1], { deleted: true });
    me.undo();
    expect([made[1].has('deleted'), made[1].get('frame'), made[1].get('geom')]).toEqual([false, [0, 0, 10, 10], 'rect']);
  });
});
