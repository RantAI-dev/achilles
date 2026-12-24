// The checker that other tests trust has to catch each kind of bad update.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { seedUpdate } from '../seed';
import { checkUpdate } from './checkUpdate';
import { box, layout, master, slide, text } from './cases';
import { cellOf, docOf, elementOf, pageOf, paragraphOf } from './docOf';

const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const table = { kind: 'table', pos: 'W', frame: [0, 0, 5, 5], rows: { r: { pos: 'V', size: 1 } }, cols: { c: { pos: 'V', size: 1 } }, cells: { 'r:c:a': {} } };
const DECK = {
  images: { i: [BLOB, 1, 1] },
  pages: { m: master, l: layout, s: { ...slide, elements: { a: box('A'), t: text(['body', 0]), g: table } } },
};

type Shared = Y.Map<unknown>;
interface Held {
  doc: Y.Doc;
  pages: Y.Map<Shared>;
  page: Shared;
  elements: Y.Map<Shared>;
  a: Shared;
  body: Y.XmlFragment;
}

function held(doc: Y.Doc): Held {
  const pages = doc.getMap<Shared>('pages');
  const page = pages.get('s')!;
  const elements = page.get('elements') as Y.Map<Shared>;
  return { doc, pages, page, elements, a: elements.get('a')!, body: elements.get('t')!.get('body') as Y.XmlFragment };
}

/** What the checker says of the one update that `change` makes. */
function said(change: (held: Held) => void): string[] {
  const before = docOf(DECK);
  const after = new Y.Doc();
  Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
  const updates: Uint8Array[] = [];
  after.on('update', (update: Uint8Array) => updates.push(update));
  after.transact(() => change(held(after)));
  expect(updates.length).toBe(1);
  return checkUpdate(before, updates[0]);
}

const words = (body: Y.XmlFragment) => (body.get(0) as Y.XmlElement);
const typed = (body: Y.XmlFragment, value: string, marks?: Record<string, unknown>) => {
  const text = new Y.XmlText();
  words(body).insert(0, [text]);
  text.insert(0, value, marks as Record<string, object>);
};

describe('an update that follows the contract', () => {
  const good: [string, (held: Held) => void][] = [
    ['sets and clears values', ({ a, page }) => {
      a.set('frame', [1, 1, 5, 5]);
      a.set('fill', { type: 'none' });
      a.delete('frame');
      a.set('frame', [2, 2, 5, 5]);
      page.set('name', 'Named');
      page.set('hidden', true);
    }],
    ['types text with marks and a paragraph attribute', ({ body }) => {
      typed(body, 'hello', { bold: {}, size: { value: 1800 }, link: { href: 'https://example.org/a' } });
      words(body).setAttribute('align', 'center');
      body.insert(1, [paragraphOf({ content: ['more', { el: 'hardBreak' }] })]);
    }],
    ['removes a paragraph', ({ body }) => {
      body.insert(1, [paragraphOf({ content: ['more'] })]);
      body.delete(0, 1);
    }],
    ['empties a body', ({ body }) => body.delete(0, 1)],
    ['makes hidden things that are complete, a cell and a picture', ({ elements, doc }) => {
      elements.set('n', elementOf({ ...box('B'), deleted: true }));
      elements.set('p', elementOf({ ...text(['title', 0]), deleted: true }));
      doc.getMap<Shared>('pages').set('q', pageOf({ ...slide, pos: 'W', deleted: true, elements: { e: box('A') } }));
      (elements.get('g')!.get('cells') as Y.Map<Shared>).set('r:c:b', cellOf({}));
      doc.getMap('images').set('j', [BLOB, 2, 2]);
      doc.getMap('settings').set('size', [1_000_000, 1_000_000]);
    }],
  ];
  for (const [name, change] of good) test(name, () => expect(said(change)).toStrictEqual([]));

  test('the seed into an empty document', () => {
    expect(checkUpdate(new Y.Doc(), seedUpdate())).toEqual([]);
  });
});

describe('an update that breaks the contract', () => {
  const bad: [string, RegExp, (held: Held) => void][] = [
    ['an unknown root', /^root other/, ({ doc }) => doc.getMap('other').set('k', 1)],
    ['an unknown key of a page', /^pages\/s\/notAKey: unknown/, ({ page }) => page.set('notAKey', 1)],
    ['a key of another kind', /^pages\/s\/elements\/a\/ends: unknown/, ({ a }) => a.set('ends', ['none', 'none'])],
    ['an unknown key of settings', /^settings\/theme: unknown/, ({ doc }) => doc.getMap('settings').set('theme', 1)],
    ['a value out of range', /^pages\/s\/elements\/a\/rot: bad value/, ({ a }) => a.set('rot', 21_600_000)],
    ['a line shape on a shape', /a\/geom: bad value/, ({ a }) => a.set('geom', 'straight')],
    ['a flag that is false', /pages\/s\/hidden: bad value/, ({ page }) => page.set('hidden', false)],
    ['a replaced shared type', /a\/body: deleted, replaced or written again/, ({ a }) => a.set('body', new Y.XmlFragment([new Y.XmlElement('paragraph')]))],
    ['a deleted element', /^pages\/s\/elements\/a: deleted, replaced/, ({ elements }) => elements.delete('a')],
    ['a fixed key written again', /a\/kind: deleted, replaced or written again/, ({ a }) => a.set('kind', 'shape')],
    ['a fixed key written later', /a\/ph: written after its thing was made/, ({ a }) => a.set('ph', ['body', 1])],
    ['a cell key with more than three parts', /cells\/r:c:n:zz!: bad key/, ({ elements }) =>
      (elements.get('g')!.get('cells') as Y.Map<Shared>).set('r:c:n:zz!', cellOf({}))],
    ['a fixed key written twice by the update that made it', /elements\/n\/kind: a fixed key written twice/, ({ elements }) => {
      elements.set('n', elementOf({ ...box('B'), deleted: true }));
      elements.get('n')!.set('kind', 'shape');
    }],
    ['a picture entry changed', /^images\/i: deleted, replaced or written again/, ({ doc }) => doc.getMap('images').set('i', [BLOB, 3, 3])],
    ['a required key deleted', /^pages\/s\/elements\/a: missing geom/, ({ a }) => a.delete('geom')],
    ['a frame deleted without a placeholder', /a: missing frame/, ({ a }) => a.delete('frame')],
    ['a new element without its body', /elements\/n: missing body/, ({ elements }) => elements.set('n', new Y.Map(Object.entries({ kind: 'text', pos: 'V', frame: [0, 0, 1, 1], deleted: true })))],
    ['a new slide without notes', /^pages\/q: missing notes/, ({ pages }) => pages.set('q', new Y.Map(Object.entries({ type: 'slide', pos: 'W', parent: 'l', deleted: true, elements: new Y.Map() })))],
    ['a new body without a paragraph', /elements\/n\/body: no paragraph/, ({ elements }) => {
      const made = elementOf({ ...box('B'), deleted: true });
      made.set('body', new Y.XmlFragment());
      elements.set('n', made);
    }],
    ['a thing shown by the update that made it', /elements\/n: shown in the update that made it/, ({ elements }) => elements.set('n', elementOf(box('B')))],
    ['a paragraph attribute out of range', /body\/.*level: bad value/, ({ body }) => words(body).setAttribute('level', 9 as unknown as string)],
    ['an unknown paragraph attribute', /body\/.*colour: unknown/, ({ body }) => words(body).setAttribute('colour', 'red')],
    ['an unknown mark', /body\/.*code: unknown/, ({ body }) => typed(body, 'x', { code: {} })],
    ['a mark out of range', /body\/.*size: bad value/, ({ body }) => typed(body, 'x', { size: { value: 1 } })],
    ['another element in a body', /body\/.*not a paragraph/, ({ body }) => body.insert(1, [new Y.XmlElement('heading')])],
    ['a row position that is none', /rows\/r\/pos: bad value/, ({ elements }) =>
      ((elements.get('g')!.get('rows') as Y.Map<Shared>).get('r') as Shared).set('pos', 'V0')],
    ['more rows stored than a table holds', /rows: more than 300 stored/, ({ elements }) => {
      const rows = elements.get('g')!.get('rows') as Y.Map<Shared>;
      for (let at = 0; at < 300; at++) rows.set(`x${at}`, new Y.Map(Object.entries({ pos: 'W', size: 1, deleted: true })));
    }],
    ['more cells than a table holds', /cells: more than 10000 stored/, ({ elements }) => {
      const cells = elements.get('g')!.get('cells') as Y.Map<Shared>;
      for (let at = 0; at < 10_000; at++) cells.set(`r:c:x${at}`, cellOf({}));
    }],
    ['too much text in a body', /body: too long/, ({ body }) => typed(body, 'x'.repeat(32_768))],
    ['more pictures than a deck holds', /^totals: more than 2000 images/, ({ doc }) => {
      for (let at = 0; at < 2000; at++) doc.getMap('images').set(`p${at}`, [BLOB, 1, 1]);
    }],
    ['a document that grows past its size', /^totals: more than 16777216 bytes/, ({ doc }) => doc.getMap('settings').set('pad', 'x'.repeat(16 * 1024 * 1024))],
  ];
  for (const [name, expected, change] of bad) {
    test(name, () => expect(said(change).join('\n')).toMatch(new RegExp(expected.source, 'm')));
  }

  test('what was wrong before the update is not held against it', () => {
    const before = docOf(DECK);
    held(before).a.set('rot', -1);
    held(before).page.set('odd', 1);
    const after = new Y.Doc();
    Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
    held(after).a.set('name', 'Fine');
    expect(checkUpdate(before, Y.encodeStateAsUpdate(after, Y.encodeStateVector(before)))).toEqual([]);
  });

  test('an update that needs what the document does not have', () => {
    const before = docOf(DECK);
    const after = new Y.Doc();
    Y.applyUpdate(after, Y.encodeStateAsUpdate(before));
    held(after).page.set('name', 'One');
    const vector = Y.encodeStateVector(after);
    held(after).page.set('name', 'Two');
    expect(checkUpdate(before, Y.encodeStateAsUpdate(after, vector))).toEqual(['the update does not apply']);
  });
});
