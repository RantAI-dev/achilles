// The room under each limit: half of what was left at the last count, at least one, given back by
// deleting; and no transaction too large.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import type { TableBox } from '../../deck';
import { patch } from '../boxActions';
import { createDeckModel } from '../createDeckModel';
import { MAX } from '../limits';
import { addsOf, sizeOf } from '../writer';
import { box } from './cases';
import { elementOf, pageOf } from './docOf';
import { modelOf, seededDoc, type Shared } from './modelOf';

const FRAME = [0, 0, 10, 10] as const;
const picture = (n: number) => ({ src: `/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-${String(n).padStart(12, '0')}`, width: 1, height: 1 });
const elementsIn = (doc: Y.Doc, page: string) => (doc.getMap<Shared>('pages').get(page)!.get('elements')) as Y.Map<Shared>;
const padded = (n: number) => String(n).padStart(4, '0');

/** The seed with `count` live slides in all; its own is the first. */
function withSlides(count: number): Y.Doc {
  const doc = seededDoc();
  doc.transact(() => {
    for (let n = 1; n < count; n++) doc.getMap('pages').set(`x${n}`, pageOf({ type: 'slide', pos: `a${padded(n)}b`, parent: 'l6' }));
  });
  return doc;
}

/** How many times `add` goes through before the room of this count is used up. */
function taken(add: () => unknown): number {
  let made = 0;
  while (typeof add() === 'string') made += 1;
  return made;
}

describe('the room that was left at the last count', () => {
  test('a page whose first counted action takes a box away is counted before it goes', () => {
    // Without the checker of the other tests: it reads the whole document for each of many updates.
    const model = createDeckModel(seededDoc(), { textOrigin: 'text' });
    model.noteSynced();
    const slide = model.actions.addSlide(null, 'l4') as string;
    const ids = model.page(slide)!.elements.map((element) => element.id);
    expect(ids).toHaveLength(3);
    model.actions.remove(slide, [ids[0]]);
    // Half of 500 less the three that were there, and the one given back.
    expect(taken(() => model.actions.addText(slide, FRAME))).toBe(249);
  });

  test('and so are the slides of a deck that was never counted', () => {
    const model = createDeckModel(withSlides(493), { textOrigin: 'text' });
    model.actions.deleteSlides(['x1']);
    expect(taken(() => model.actions.addSlide(null))).toBe(4);
  });

  test('half of it is given out, and nothing is written of what does not fit', () => {
    const { model, actions, sent } = modelOf(withSlides(494));
    model.noteSynced();
    expect(actions.duplicateSlides(['x1', 'x2', 'x3', 'x4'])).toEqual({ refused: 'slides' });
    expect([sent.length, model.slides().length]).toEqual([0, 494]);
    expect(actions.duplicateSlides(['x1', 'x2', 'x3'])).toHaveLength(3);
    expect(actions.addSlide(null)).toEqual({ refused: 'slides' });
    actions.deleteSlides(['x1']);
    const made = actions.addSlide(null) as string;
    expect(typeof made).toBe('string');
    expect(actions.addSlide(null)).toEqual({ refused: 'slides' });
    // Undo and redo are not held to it, and what undo takes back is room again.
    model.history.undo();
    expect(typeof actions.addSlide(null)).toBe('string');
    model.history.undo();
    model.history.undo();
    model.history.undo();
    expect(model.slides()).toHaveLength(494);
    expect(actions.duplicateSlides(['x1', 'x2', 'x3'])).toHaveLength(3);
    // A new count: 497 slides leave room for one.
    model.noteSynced();
    expect(typeof actions.addSlide(null)).toBe('string');
    expect(actions.addSlide(null)).toEqual({ refused: 'slides' });
  });

  test('at least one, and none without room; counted at the first action when nothing was counted', () => {
    const last = modelOf(withSlides(499));
    expect(typeof last.actions.addSlide(null)).toBe('string');
    expect(last.actions.addSlide(null)).toEqual({ refused: 'slides' });
    const full = modelOf(withSlides(500));
    expect(full.actions.addSlide(null)).toEqual({ refused: 'slides' });
    expect(full.actions.duplicateSlides(['x1'])).toEqual({ refused: 'slides' });
    expect(full.sent).toStrictEqual([]);
  });

  test('the elements of a page are counted by page, and a new page has its own room', () => {
    const doc = seededDoc();
    doc.transact(() => {
      for (let n = 0; n < 494; n++) elementsIn(doc, 's1').set(`e${n}`, elementOf({ kind: 'line', pos: `a${padded(n)}b`, frame: [0, 0, 1, 1] }));
    });
    const { model, actions } = modelOf(doc);
    // 496 are there, so there is room for two.
    expect(typeof actions.addText('s1', FRAME)).toBe('string');
    expect(actions.duplicate('s1', ['e1', 'e2'], [1, 1])).toEqual({ refused: 'pageElements' });
    expect(typeof actions.addText('s1', FRAME)).toBe('string');
    expect(actions.addText('s1', FRAME)).toEqual({ refused: 'pageElements' });
    actions.remove('s1', ['e1']);
    expect(typeof actions.addText('s1', FRAME)).toBe('string');
    const [copy] = actions.duplicateSlides(['s1']) as string[];
    expect(model.page(copy)!.elements).toHaveLength(498);
    expect(typeof actions.addText('l1', FRAME)).toBe('string');
  });

  test('what stays stored is not given back', () => {
    const doc = seededDoc();
    doc.transact(() => {
      for (let n = 0; n < 1998; n++) doc.getMap('images').set(`p${n}`, [picture(n).src, 1, 1]);
    });
    const { model, actions } = modelOf(doc);
    expect(typeof actions.addImage('s1', picture(5000), FRAME)).toBe('string');
    model.history.undo();
    expect(actions.addImage('s1', picture(5001), FRAME)).toEqual({ refused: 'images' });
    // A picture that is stored needs no new entry.
    expect(typeof actions.addImage('s1', picture(5000), FRAME)).toBe('string');
  });
});

describe('what an action changes, not only what it makes', () => {
  /** A deck and a model without the checker of the other tests. */
  function started() {
    const doc = seededDoc();
    const model = createDeckModel(doc, { textOrigin: 'text' });
    let sent = 0;
    doc.on('update', (_update: Uint8Array, origin: unknown) => void (sent += origin === 'remote' ? 0 : 1));
    /** All but `left` bytes of the document are taken by what others wrote, and that is counted. */
    const fill = (left: number) => {
      const size = MAX.bytes - Y.encodeStateAsUpdate(doc).length - left;
      doc.transact(() => doc.getMap('pad').set('k', 'x'.repeat(size)), 'remote');
      model.noteSynced();
    };
    const state = () => [sent, model.history.manager.undoStack.length, Y.encodeStateAsUpdate(doc).length];
    return { doc, model, actions: model.actions, history: model.history, fill, state };
  }

  function withTable() {
    const made = started();
    const id = made.actions.addTable('s1', 20, 20, [0, 0, 1000, 1000]) as string;
    const table = () => made.model.page('s1')!.elements.find((found) => found.id === id) as TableBox;
    const [rows, cols] = [table().rows.map((row) => row.id), table().cols.map((col) => col.id)];
    const whole = { from: [rows[0], cols[0]], to: [rows[19], cols[19]] } as const;
    made.history.cut();
    return { ...made, id, table, rows, whole };
  }

  test('a large area that does not fit is refused: nothing is written and there is no step', () => {
    const { actions, fill, state, id, whole } = withTable();
    fill(1500);
    const before = state();
    expect(actions.formatCells('s1', id, whole, { fill: { type: 'none' }, vAlign: 'top' })).toEqual({ refused: 'bytes' });
    expect(state()).toEqual(before);
  });

  test('and a merge that copies more text than there is room for', () => {
    const { doc, actions, fill, state, id, whole, rows } = withTable();
    const cells = doc.getMap<Y.Map<Y.Map<Y.Map<Y.XmlFragment>>>>('pages').get('s1')!.get('elements')!.get(id)!.get('cells') as unknown as Y.Map<Y.Map<Y.XmlFragment>>;
    const second = [...cells].find(([key]) => key.startsWith(`${rows[1]}:${whole.from[1]}:`))![1].get('body')!;
    doc.transact(() => (second.get(0) as Y.XmlElement).insert(0, [new Y.XmlText('x'.repeat(2000))]), 'text');
    fill(1500);
    const before = state();
    expect(actions.merge('s1', id, { from: whole.from, to: [rows[1], whole.from[1]] })).toEqual({ refused: 'bytes' });
    expect(state()).toEqual(before);
  });

  test('and so are many boxes moved at once', () => {
    const { actions, fill, state } = started();
    const ids = Array.from({ length: 40 }, () => actions.addShape('s1', 'rect', [0, 0, 10, 10]) as string);
    fill(1500);
    const before = state();
    expect(actions.place('s1', new Map(ids.map((id) => [id, { frame: [5, 5, 20, 20] as const, rot: 0, flip: null }])))).toEqual({ refused: 'bytes' });
    expect(state()).toEqual(before);
  });

  test('a deck without room can still be made smaller', () => {
    const { model, actions, fill, id, table, rows, whole } = withTable();
    const box = actions.addText('s1', FRAME) as string;
    const slide = actions.addSlide('s1') as string;
    actions.formatCells('s1', id, whole, { fill: { type: 'none' } });
    actions.merge('s1', id, { from: whole.from, to: [rows[1], whole.from[1]] });
    actions.setHeaderRow('s1', id, true);
    fill(100);
    expect(actions.addText('s1', FRAME)).toEqual({ refused: 'bytes' });

    expect(actions.remove('s1', [box])).toBeUndefined();
    expect(actions.deleteSlides([slide])).toBeUndefined();
    expect(actions.unmerge('s1', id, whole)).toBeUndefined();
    expect(actions.setHeaderRow('s1', id, false)).toBeUndefined();
    expect(actions.formatCells('s1', id, { from: whole.from, to: whole.from }, { fill: null, borderTop: null })).toBeUndefined();
    expect(actions.deleteRows('s1', id, [rows[19]])).toBeUndefined();
    expect([model.slides().length, table().rows.length, table().headerRow]).toEqual([1, 19, false]);
    expect(model.page('s1')!.elements.some((element) => element.id === box)).toBe(false);
  });

  test('the next count finds the room that others gave back', () => {
    const { doc, model, actions, fill, id, whole } = withTable();
    fill(1500);
    doc.transact(() => doc.getMap('pad').delete('k'), 'remote');
    const format = () => actions.formatCells('s1', id, whole, { vAlign: 'bottom' });
    expect(format()).toEqual({ refused: 'bytes' });
    model.noteSynced();
    expect(format()).toBeUndefined();
  });

  test('a key that is set counts as one block, one that is deleted as none', () => {
    const map = new Y.Doc().getMap<unknown>('m');
    const writes = [...patch(map, [['a', 1], ['b', undefined]]), ...patch(map, [['c', undefined]])];
    const { blocks, bytes } = addsOf({ result: undefined, writes, adds: { blocks: 5, bytes: 100 } });
    expect([blocks, bytes]).toEqual([6, 100 + sizeOf([['a', 1]])]);
    expect(writes.map((write) => write.places)).toEqual([2, 1]);
  });
});

/** A slide `s1` with one more text box, `long`, made of these paragraphs. */
function withBody(paragraphs: (Y.XmlText | Y.XmlElement)[][]): Y.Doc {
  const doc = seededDoc();
  const element = elementOf({ ...box('z'), kind: 'text' });
  const body = new Y.XmlFragment();
  body.insert(0, paragraphs.map((children) => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, children);
    return paragraph;
  }));
  element.set('body', body);
  elementsIn(doc, 's1').set('long', element);
  return doc;
}

const written = (length: number) => new Y.XmlText('x'.repeat(length));
const hardBreak = () => new Y.XmlElement('hardBreak');
const slideNumber = () => new Y.XmlElement('slideNumber');

describe('one body and one table', () => {
  // 32,767: the text, one break, one slide number and one empty text node.
  const full = () => [[written(32_764), hardBreak(), slideNumber()], [new Y.XmlText()]];

  test('32,767 units are copied, where a break, a slide number and an empty text node count as one', () => {
    const { actions } = modelOf(withBody(full()));
    expect(actions.duplicate('s1', ['long'], [1, 1])).toHaveLength(1);
  });

  for (const [name, more] of [
    ['one character', () => written(1)],
    ['one break', hardBreak],
    ['one slide number', slideNumber],
    ['one empty text node', () => new Y.XmlText()],
  ] as const) {
    test(`with ${name} more it is refused`, () => {
      const { actions, sent } = modelOf(withBody([...full(), [more()]]));
      expect(actions.duplicate('s1', ['long'], [1, 1])).toEqual({ refused: 'text' });
      expect(actions.duplicateSlides(['s1'])).toEqual({ refused: 'text' });
      expect(sent).toEqual([]);
    });
  }

  test('a body of 1,001 paragraphs and a table of 76 rows are not copied', () => {
    const many = withBody(Array.from({ length: 1001 }, () => []));
    expect(modelOf(many).actions.duplicate('s1', ['long'], [1, 1])).toEqual({ refused: 'text' });
    const doc = seededDoc();
    const rows = Object.fromEntries(Array.from({ length: 76 }, (_, n) => [`r${n}`, { pos: `a${padded(n)}b`, size: 1 }]));
    elementsIn(doc, 's1').set('grid', elementOf({ kind: 'table', pos: 'x', frame: [0, 0, 1, 1], rows, cols: { c: { pos: 'V', size: 1 } }, cells: {} }));
    expect(modelOf(doc).actions.duplicate('s1', ['grid'], [1, 1])).toEqual({ refused: 'table' });
  });
});

test('a large action is written in several updates, each within the limit, and is one step', () => {
  const doc = seededDoc();
  doc.transact(() => {
    for (let n = 0; n < 20; n++) {
      elementsIn(doc, 's1').set(`e${n}`, elementOf({ ...box(`a${padded(n)}b`), body: [{ content: ['x'.repeat(30_000)] }] }));
    }
  });
  const { model, actions, sent } = modelOf(doc);
  const [copy] = actions.duplicateSlides(['s1']) as string[];
  expect(sent.length).toBeGreaterThan(2);
  expect(Math.max(...sent.map((update) => update.length))).toBeLessThanOrEqual(512 * 1024);
  expect(sent.reduce((sum, update) => sum + update.length, 0)).toBeGreaterThan(512 * 1024);
  expect(model.page(copy)!.elements).toHaveLength(22);
  model.history.undo();
  expect([model.slides().length, model.history.canUndo]).toEqual([1, false]);
  model.history.redo();
  expect(model.page(copy)!.elements).toHaveLength(22);
});
