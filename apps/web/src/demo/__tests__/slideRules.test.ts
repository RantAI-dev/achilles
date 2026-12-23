// What the demo refuses in an update of a deck, each refusal beside the nearest accepted change: the
// first content and where things stand. The cases follow crates/achilles-slides/tests/{first_content,
// structure,edges}.rs.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { seedUpdate } from '../../modules/workspace/slides/model/seed';
import { slideRules } from '../slideRules';
import { anyContent, rawUpdate, textValue } from './sheetRulesSupport';
import {
  BLOB,
  BODY,
  body,
  CELL,
  change,
  CONTEXT,
  copyOf,
  deck,
  type Edit,
  elementEntries,
  elementOf,
  elementsOf,
  type Entries,
  FOREIGN,
  idOf,
  judged,
  make,
  MAP,
  pageEntries,
  pageOf,
  pagesOf,
  picture,
  set,
  tableOf,
  takes,
  TRACK,
} from './slideRulesSupport';

const base = deck();

const refused = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, false]);
const accepted = (label: string, edit: Edit) => expect([label, judged(base, edit)]).toStrictEqual([label, true]);

type Place = 'pages' | 'elements' | 'rows' | 'cols' | 'cells';

const placeOf = (doc: Y.Doc, place: Place): Y.Map<unknown> =>
  place === 'pages' ? pagesOf(doc) : place === 'elements' ? elementsOf(doc) : tableOf(doc, place);

const add = (place: Place, id: string, entries: Entries): Edit => (doc) => void make(placeOf(doc, place), id, entries);

const without = (entries: Entries, key: string): Entries => ({ ...entries, [key]: undefined });

describe('the first content of a deck', () => {
  const resize = (doc: Y.Doc) => void doc.getMap('settings').set('size', [9_144_000, 6_858_000]);
  const seeded = () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, seedUpdate());
    return doc;
  };

  test('an empty deck takes the seed byte for byte and nothing else', () => {
    expect(takes(new Y.Doc(), seedUpdate())).toBe(true);
    const others: [string, Uint8Array][] = [
      ['a shortened copy', seedUpdate().slice(0, -1)],
      ['another deck', Y.encodeStateAsUpdate(base)],
      ['one setting', change(new Y.Doc(), resize)],
      ['the seed and one more key', Y.mergeUpdates([seedUpdate(), change(copyOf(seeded(), 7), resize)])],
      ['the seed with a delete', Uint8Array.from([...seedUpdate().slice(0, -1), 1, 1, 1, 0, 1])],
    ];
    for (const [label, update] of others) {
      let taken: boolean;
      try {
        taken = takes(new Y.Doc(), update);
      } catch {
        taken = false;
      }
      expect([label, taken]).toStrictEqual([label, false]);
    }
  });

  test('two members may send the seed, and an edit follows', () => {
    const check = slideRules.open(new Y.Doc(), CONTEXT);
    expect([check.takes(seedUpdate()), check.takes(seedUpdate()), check.takes(change(copyOf(seeded(), 7), resize))]).toStrictEqual([true, true, true]);
    check.destroy();
  });

  test('after the seed its client writes nothing new', () => {
    expect(takes(seeded(), change(copyOf(seeded(), 1), resize))).toBe(false);
    expect(takes(seeded(), change(copyOf(seeded(), 7), resize))).toBe(true);
  });
});

describe('roots and keys', () => {
  test('an unknown root is refused', () => {
    refused('a root of no name', (doc) => void doc.getMap('extra').set('size', 1));
    refused('a list item in a Map root', (doc) => void doc.getArray('extra').push(['s9']));
    accepted('the size of the slide', (doc) => void doc.getMap('settings').set('size', [914_400, 914_400]));
  });

  test('an unknown key is refused everywhere', () => {
    const things: [string, (doc: Y.Doc) => Y.Map<unknown>][] = [
      ['settings', (doc) => doc.getMap('settings')],
      ['a page', (doc) => pageOf(doc)],
      ['an element', (doc) => elementOf(doc, 'e1')],
      ['a row', (doc) => tableOf(doc, 'rows').get('r1')!],
      ['a cell', (doc) => tableOf(doc, 'cells').get('r1:c1:n1')!],
    ];
    for (const [label, thing] of things) refused(label, (doc) => void thing(doc).set('colour', 'x'));
  });
});

/** The complete thing passes, and each of the same thing without one of its keys is refused. */
function everyKeyIsNeeded(place: Place, id: string, entries: Entries, label: string) {
  accepted(label, add(place, id, entries));
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) refused(`${label} without ${key}`, add(place, id, without(entries, key)));
  }
}

describe('a new thing', () => {
  test('brings every required key: a page', () => {
    for (const type of ['slide', 'layout', 'master']) everyKeyIsNeeded('pages', 'n1', pageEntries(type), type);
  });

  test('brings every required key: an element', () => {
    for (const kind of ['text', 'shape', 'line', 'image', 'table']) everyKeyIsNeeded('elements', 'n1', elementEntries(kind), kind);
  });

  test('brings every required key: a row, a column and a cell', () => {
    everyKeyIsNeeded('rows', 'r9', TRACK, 'a row');
    everyKeyIsNeeded('cols', 'c9', TRACK, 'a column');
    everyKeyIsNeeded('cells', 'r9:c9:n9', CELL, 'a cell');
  });

  test('with `ph` needs no frame and no picture', () => {
    for (const kind of ['text', 'shape', 'image', 'table']) {
      accepted(kind, add('elements', 'n1', elementEntries(kind, true)));
      accepted(`${kind} framed`, add('elements', 'n1', { ...elementEntries(kind, true), frame: [0, 0, 1, 1] }));
    }
  });

  test('may name its type and kind after its other keys', () => {
    const reversed = (entries: Entries) => Object.fromEntries(Object.entries(entries).reverse());
    accepted('kind and ph last', add('elements', 'n1', reversed(elementEntries('table', true))));
    accepted('type last', add('pages', 'n1', reversed(pageEntries('master'))));
  });

  test('of no known type or kind is refused', () => {
    refused('an unknown kind', add('elements', 'n1', { ...elementEntries('text'), kind: 'chart' }));
    refused('an unknown type', add('pages', 'n1', { ...pageEntries('slide'), type: 'note' }));
  });
});

describe('what is fixed', () => {
  test('a fixed key is written only when the thing is made', () => {
    // No value of `ph` stands on `e1`, so only the rule of the key speaks.
    refused('ph added later', (doc) => void elementOf(doc, 'e1').set('ph', ['body', 1]));
    refused('a kind changed', (doc) => void elementOf(doc, 'e1').set('kind', 'shape'));
    refused('a kind written again', (doc) => void elementOf(doc, 'e1').set('kind', 'text'));
    refused('a type changed', (doc) => void pageOf(doc).set('type', 'layout'));
  });

  test('a nested type is never replaced', () => {
    const cases: [string, (doc: Y.Doc) => Y.Map<unknown>, string, unknown][] = [
      ['the elements', (doc) => pageOf(doc), 'elements', MAP],
      ['the notes', (doc) => pageOf(doc), 'notes', BODY],
      ['a body', (doc) => elementOf(doc, 'e1'), 'body', BODY],
      ['the rows', (doc) => elementOf(doc, 't1'), 'rows', MAP],
      ['the cells', (doc) => elementOf(doc, 't1'), 'cells', MAP],
      ['the body of a cell', (doc) => tableOf(doc, 'cells').get('r1:c1:n1')!, 'body', BODY],
    ];
    for (const [label, thing, key, value] of cases) refused(label, (doc) => set(thing(doc), key, value));
  });

  test('a shared type stands only where the key takes one', () => {
    const text = elementEntries('text');
    const slide = pageEntries('slide');
    refused('a Map as a name', add('elements', 'n1', { ...text, name: MAP }));
    refused('a Map as a body', add('elements', 'n1', { ...text, body: MAP }));
    refused('a fragment as elements', add('pages', 'n1', { ...slide, elements: BODY }));
    refused('a value as notes', add('pages', 'n1', { ...slide, notes: 'Hello' }));
    refused('a value as elements', add('pages', 'n1', { ...slide, elements: {} }));
    refused('an Array as a frame', (doc) => void elementOf(doc, 'e1').set('frame', new Y.Array()));
    refused('a text as a body', add('elements', 'n1', { ...text, body: new Y.XmlText() }));
    refused('an element as a body', add('elements', 'n1', { ...text, body: new Y.XmlElement('paragraph') }));
    refused('a subdocument', (doc) => void elementOf(doc, 'e1').set('name', new Y.Doc()));
    refused('a value as an element', (doc) => void elementsOf(doc).set('n1', 'x' as never));
    refused('a fragment as a page', (doc) => void pagesOf(doc).set('n1', body() as never));
    refused('a Map as type', add('pages', 'n1', { ...slide, type: MAP }));
    refused('a Map as kind', add('elements', 'n1', { ...text, kind: MAP }));
    refused('a Map as ph', add('elements', 'n1', { ...elementEntries('image'), ph: MAP }));
    refused('an Array in a map of things', (doc) => void elementsOf(doc).set('n1', new Y.Array() as never));
  });

  test('a nested type and `ph` stand only where the page puts them', () => {
    const cases: [string, string, unknown][] = [
      ['line', 'body', BODY],
      ['image', 'body', BODY],
      ['table', 'body', BODY],
      ['text', 'rows', MAP],
      ['shape', 'cols', MAP],
      ['image', 'cells', MAP],
      ['line', 'ph', ['body', 1]],
      ['text', 'ph', ['chart', 1]],
      ['text', 'ph', ['body', -1]],
      ['text', 'ph', ['body']],
    ];
    for (const [kind, key, value] of cases) refused(`${key} on a ${kind}`, add('elements', 'n1', { ...elementEntries(kind), [key]: value }));
    for (const type of ['layout', 'master']) refused(`notes on a ${type}`, add('pages', 'n1', { ...pageEntries(type), notes: BODY }));
  });
});

describe('ids', () => {
  test('the key of a thing is an id', () => {
    const cases: [Place, string, string, Entries][] = [
      ['pages', 'a b', 'a-b', pageEntries('slide')],
      ['elements', 'a'.repeat(17), 'a'.repeat(16), elementEntries('line')],
      ['rows', 'r:9', 'r9', TRACK],
      ['cols', '', 'c9', TRACK],
      ['cells', 'r1:c1', 'r1:c1:n9', CELL],
    ];
    for (const [place, bad, good, entries] of cases) {
      refused(`${place} ${bad}`, add(place, bad, entries));
      accepted(`${place} ${good}`, add(place, good, entries));
    }
  });

  test('the key of a thing is used once, also by two who make it at once', () => {
    const pairs: [Place, string, Entries][] = [
      ['pages', 'n1', pageEntries('slide')],
      ['elements', 'n1', elementEntries('line')],
      ['rows', 'r9', TRACK],
    ];
    for (const [place, id, entries] of pairs) {
      const made = (client: number, key: string) => change(copyOf(base, client), add(place, key, entries));
      for (const [first, second] of [[43, 44], [44, 43]]) {
        const check = slideRules.open(base, CONTEXT);
        expect([place, check.takes(made(first, id)), check.takes(made(second, id))]).toStrictEqual([place, true, false]);
        check.destroy();
      }
    }
    refused('a stored key', add('elements', 'e1', elementEntries('line')));
    refused('two in one update', (doc) => {
      make(elementsOf(doc), 'n1', elementEntries('line'));
      make(elementsOf(doc), 'n1', elementEntries('line'));
    });
  });
});

describe('the pictures of a deck', () => {
  const entry = (id: string, value: unknown): Edit => (doc) => void doc.getMap('images').set(id, value);
  const [source] = picture(BLOB(2));

  test('an entry is written once and has its shape', () => {
    accepted('a new entry', entry('img2', picture(BLOB(2))));
    accepted('the least and the most', entry('img2', [source, 1, 16_384]));
    refused('an entry rewritten', entry('img1', picture(BLOB(2))));
    refused('no height', entry('img2', [source, 640]));
    refused('a fourth value', entry('img2', [source, 640, 480, 1]));
    refused('no width', entry('img2', [source, 0, 480]));
    refused('too high', entry('img2', [source, 640, 16_385]));
    refused('a source elsewhere', entry('img2', ['https://example.com/a.png', 640, 480]));
    refused('an id in capitals', entry('img2', [`/v1/blobs/${BLOB(2).toUpperCase().replace('A0A0', 'A0A1')}`, 640, 480]));
    refused('no list', entry('img2', 'img'));
    refused('a key that is no id', entry('img 2', picture(BLOB(2))));
    refused('a Map as an entry', entry('img2', new Y.Map()));
    refused('an entry taken back', (doc) => void doc.getMap('images').delete('img1'));
  });

  test('a picture is one the deck may name', () => {
    refused('a blob of another organization', entry('img2', picture(FOREIGN)));
  });

  test('an entry is one value, not two and not one deleted at once', () => {
    const value = [117, 3, ...textValue(source as string), 125, 0x80, 0x0a, 125, 0x80, 0x07];
    const written = (values: number, deleted: [number, number][] = []) =>
      rawUpdate(43, 0, [{ parent: 'images', key: 'img2', content: anyContent(...Array.from({ length: values }, () => value)) }], deleted);
    expect(takes(base, written(1))).toBe(true);
    expect(takes(base, written(1, [[0, 1]]))).toBe(false);
    expect(takes(base, written(2))).toBe(false);
    expect(takes(base, written(2, [[1, 1]]))).toBe(false);
    expect(takes(base, written(2, [[0, 2]]))).toBe(false);
  });
});

test('a value stands under nothing but a thing', () => {
  const [client, clock] = idOf(elementOf(base, 'e1'));
  // The clock of the element is followed by the value of its first key.
  const under = rawUpdate(43, 0, [{ parent: [client, clock + 1], content: { ref: 7, bytes: [1] } }]);
  expect(takes(base, under)).toBe(false);
});

test('types that hold each other are refused', () => {
  const ring = (length: number) =>
    rawUpdate(43, 0, Array.from({ length }, (_, n) => ({ parent: [43, (n + 1) % length] as [number, number], content: { ref: 7, bytes: [1] } })));
  for (const length of [1, 2]) {
    let taken: boolean;
    try {
      taken = takes(base, ring(length));
    } catch {
      taken = false;
    }
    expect([length, taken]).toStrictEqual([length, false]);
  }
});

test('an update that leaves a gap is refused', () => {
  const writer = copyOf(base, 43);
  change(writer, (doc) => void pageOf(doc).set('name', 'One'));
  expect(takes(base, change(writer, (doc) => void pageOf(doc).set('name', 'Two')))).toBe(false);
});

test('the empty update and one seen before change nothing', () => {
  const named = change(copyOf(base, 43), (doc) => void pageOf(doc).set('name', 'Plan'));
  const check = slideRules.open(base, CONTEXT);
  expect([check.takes(Uint8Array.from([0, 0])), check.takes(named), check.takes(named)]).toStrictEqual([true, true, true]);
  check.destroy();
});

test('a reference to what is not there passes', () => {
  accepted('references to nothing', (doc) => {
    const element = elementOf(doc, 'p1');
    element.set('group', 'nogroup');
    element.set('image', 'noimage');
    element.set('link', { page: 'nopage' });
    pageOf(doc).set('parent', 'nolayout');
    tableOf(doc, 'cells').get('r1:c1:n1')!.set('spanTo', ['nor', 'noc']);
    elementOf(doc, 'sh1').set('fill', { type: 'image', image: 'noimage' });
  });
});
