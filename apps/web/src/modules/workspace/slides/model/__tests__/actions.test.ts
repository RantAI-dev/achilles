// Each action on slides and boxes: what it writes, that it is one step, and that nothing is written
// when there is nothing to do.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { createDeckModel } from '../createDeckModel';
import { seedIfEmpty } from '../firstContent';
import { seedUpdate } from '../seed';
import { copyOf, modelOf, seededDoc, TEXT_ORIGIN, type Shared } from './modelOf';
import { bodyOf, elementOf } from './docOf';

const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const FRAME = [100, 200, 3000, 4000] as const;

const plain = (value: unknown): unknown => (value instanceof Y.AbstractType ? value.toJSON() : value);
const keysOf = (map: Shared) => Object.fromEntries([...map].map(([key, value]) => [key, plain(value)]));

describe('a table with a row nobody can show', () => {
  test('is copied without that row, its cells and the merge that ends on it', () => {
    const start = seededDoc();
    const elements = start.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    const track = (pos: string, size: number) => ({ pos, size });
    const rows = { r1: track('V', 9), r2: track('W', 0), r3: track('X', 9) };
    const cells = { 'r1:c1:a': { spanTo: ['r2', 'c1'] }, 'r2:c1:a': {}, 'r3:c1:a': {} };
    elements.set('grid', elementOf({ kind: 'table', pos: 'W', frame: [...FRAME], rows, cols: { c1: track('V', 9) }, cells }));
    const { actions, elementsOf } = modelOf(start);
    const [made] = actions.duplicate('s1', ['grid'], [1, 1]) as string[];
    const copy = elementsOf('s1').get(made)!;
    const held = (key: string) => [...(copy.get(key) as Y.Map<Shared>).values()];
    expect(held('rows').map((row) => row.get('size'))).toStrictEqual([9, 9]);
    expect(held('cells').map((cell) => cell.has('spanTo'))).toStrictEqual([false, false]);
  });
});

describe('the first content', () => {
  test('an empty document reads as the seed, and reading writes nothing', () => {
    const { doc, model, sent } = modelOf(new Y.Doc());
    expect(model.slides().map((slide) => slide.id)).toEqual(['s1']);
    expect(model.layouts()).toHaveLength(6);
    expect(model.page('s1')!.elements).toHaveLength(2);
    expect(model.textRules({ page: 's1', notes: true })).not.toBeNull();
    // Nothing to bind an editor to until the deck is there.
    expect(model.body({ page: 's1', notes: true })).toBeNull();
    model.actions.deleteSlides(['gone']);
    model.actions.setHidden(['s1'], false);
    expect(model.history.undo()).toBe(false);
    expect([sent.length, doc.store.clients.size]).toEqual([0, 0]);
  });

  test('the first action sends the seed as an update of its own, from another client than 1', () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const { model, sent } = modelOf(doc);
    const heard: boolean[] = [];
    model.subscribe((change) => heard.push(change.list));
    const made = model.actions.addSlide('s1') as string;
    expect(doc.clientID).not.toBe(1);
    expect(Buffer.from(sent[0]).equals(Buffer.from(seedUpdate()))).toBe(true);
    expect(model.slides().map((slide) => slide.id)).toEqual(['s1', made]);
    expect(model.body({ page: 's1', notes: true })).not.toBeNull();
    expect(heard).toContain(true);
    // The seed is no step of this person.
    model.history.undo();
    expect([model.slides().length, model.history.canUndo]).toEqual([1, false]);
  });

  test('`seedIfEmpty` hands the bytes on once, and a model that waited follows', () => {
    const doc = new Y.Doc();
    const model = createDeckModel(doc, { textOrigin: TEXT_ORIGIN });
    let told = 0;
    model.page('s1');
    model.subscribe((change) => (told += change.pages.has('s1') ? 1 : 0));
    const sent: Uint8Array[] = [];
    seedIfEmpty(doc, (bytes) => sent.push(bytes));
    seedIfEmpty(doc, (bytes) => sent.push(bytes));
    expect([sent.length, told]).toEqual([1, 1]);
    expect(model.body({ page: 's1', notes: true })).not.toBeNull();
    model.destroy();
  });
});

describe('slides', () => {
  test('a new slide has the placeholders of its layout but date, footer and number, without frames', () => {
    const { model, actions, pages, elementsOf } = modelOf();
    const id = actions.addSlide('s1', 'l2') as string;
    expect(model.slides().map((slide) => [slide.id, slide.layout])).toEqual([['s1', 'l1'], [id, 'l2']]);
    expect(pages.get(id)!.get('parent')).toBe('l2');
    const made = [...elementsOf(id).values()];
    expect(made.map((element) => (element.get('ph') as unknown[])[0]).sort()).toEqual(['object', 'title']);
    expect(made.map((element) => [element.get('kind'), element.has('frame'), (element.get('body') as Y.XmlFragment).length])).toEqual([
      ['text', false, 1],
      ['text', false, 1],
    ]);
    expect(model.page(id)!.elements.filter((element) => element.from === 'slide').map((element) => element.frame)).toEqual([
      [838_200, 365_125, 10_515_600, 1_325_563],
      [838_200, 1_825_625, 10_515_600, 4_351_338],
    ]);
    model.history.undo();
    expect(model.slides()).toHaveLength(1);
    expect(pages.get(id)!.get('deleted')).toBe(true);
    model.history.redo();
    expect(model.slides()).toHaveLength(2);
  });

  test('a new slide goes first without a slide before it, and takes the layout of the one before', () => {
    const { model, actions } = modelOf();
    const first = actions.addSlide(null) as string;
    const next = actions.addSlide(first) as string;
    expect(model.slides().map((slide) => slide.id)).toEqual([first, next, 's1']);
    expect(model.slides().map((slide) => slide.layout)).toEqual(['l1', 'l1', 'l1']);
    expect(actions.addSlide('nothing')).toBeNull();
    expect(actions.addSlide('s1', 'nothing')).toBeNull();
  });

  test('copies of slides come after the last of them, with new ids inside and the same text and notes', () => {
    const { doc, model, actions, pages, elementsOf } = modelOf();
    const second = actions.addSlide('s1', 'l2') as string;
    const title = [...elementsOf(second).keys()][0];
    const body = elementsOf(second).get(title)!.get('body') as Y.XmlFragment;
    doc.transact(() => {
      const text = new Y.XmlText();
      (body.get(0) as Y.XmlElement).insert(0, [text]);
      text.insert(0, 'Plan', { bold: {} });
      (body.get(0) as Y.XmlElement).setAttribute('align', 'center');
    }, TEXT_ORIGIN);
    const box = actions.addShape(second, 'ellipse', FRAME) as string;
    const gone = actions.addText(second, FRAME) as string;
    actions.remove(second, [gone]);
    elementsOf(second).get(box)!.set('group', 'g1');
    elementsOf(second).get(title)!.set('group', 'g1');
    const third = actions.addSlide(second) as string;
    const [one, two] = actions.duplicateSlides([second, 's1']) as string[];
    expect(model.slides().map((slide) => slide.id)).toEqual(['s1', second, one, two, third]);
    expect(pages.get(one)!.get('parent')).toBe('l1');
    const copies = [...elementsOf(two)];
    expect(copies).toHaveLength(3);
    expect(copies.some(([id]) => [title, box, gone].includes(id))).toBe(false);
    const groups = copies.map(([, element]) => element.get('group')).filter(Boolean);
    expect([groups.length, new Set(groups).size, groups[0] === 'g1']).toEqual([2, 1, false]);
    const copied = copies.find(([, element]) => (element.get('ph') as unknown[] | undefined)?.[0] === 'title')![1].get('body') as Y.XmlFragment;
    expect(copied.toString()).toBe((elementsOf(second).get(title)!.get('body') as Y.XmlFragment).toString());
    model.history.undo();
    expect(model.slides().map((slide) => slide.id)).toEqual(['s1', second, third]);
  });

  test('slides move together, and only what moves gets a new position', () => {
    const { model, actions, pages, sent } = modelOf();
    const b = actions.addSlide('s1') as string;
    const c = actions.addSlide(b) as string;
    const d = actions.addSlide(c) as string;
    const order = () => model.slides().map((slide) => slide.id);
    const positions = () => Object.fromEntries(order().map((id) => [id, pages.get(id)!.get('pos') as string]));
    const before = positions();
    const quiet = sent.length;
    actions.moveSlides([b, c], d);
    actions.moveSlides([d], null);
    actions.moveSlides(['s1'], b);
    actions.moveSlides([], null);
    actions.moveSlides(['nothing'], 's1');
    expect(sent.length).toBe(quiet);
    actions.moveSlides([d, b], 's1');
    expect(order()).toEqual([b, d, 's1', c]);
    expect([positions().s1, positions()[c]]).toEqual([before.s1, before[c]]);
    actions.moveSlides([b], null);
    expect(order()).toEqual([d, 's1', c, b]);
    model.history.undo();
    model.history.undo();
    expect(order()).toEqual(['s1', b, c, d]);
  });

  test('deleting, hiding, naming and a transition, each written only when it changes something', () => {
    const { model, actions, pages, sent } = modelOf();
    const b = actions.addSlide('s1') as string;
    actions.setHidden(['s1', b, 'nothing'], true);
    actions.setSlideName(b, 'Second\u0007 slide\n');
    actions.setTransition([b], { type: 'fade', ms: 300 });
    expect(model.slides().map((slide) => [slide.hidden, slide.name])).toEqual([[true, null], [true, 'Second slide']]);
    expect(model.page(b)!.transition).toEqual({ type: 'fade', ms: 300 });
    const quiet = sent.length;
    actions.setHidden(['s1', b], true);
    actions.setSlideName(b, 'Second slide');
    actions.setTransition([b], { type: 'fade', ms: 300 });
    actions.setTransition([b], { type: 'fade', ms: 5 });
    actions.setSlideName('l1', 'No slide');
    expect(sent.length).toBe(quiet);
    actions.setHidden([b], false);
    actions.setSlideName(b, '');
    actions.setTransition([b], null);
    expect([pages.get(b)!.has('hidden'), pages.get(b)!.has('name'), pages.get(b)!.has('transition')]).toEqual([false, false, false]);
    actions.deleteSlides(['s1', b, 'l1']);
    expect(model.slides()).toStrictEqual([]);
    expect([pages.get('s1')!.get('deleted'), pages.get('l1')!.has('deleted')]).toEqual([true, false]);
    model.history.undo();
    expect(model.slides()).toHaveLength(2);
    const made = actions.addSlide(null) as string;
    expect(model.slides()[0].id).toBe(made);
  });

  test('a slide can be made in a deck with no slide', () => {
    const { model, actions } = modelOf();
    actions.deleteSlides(['s1']);
    const made = actions.addSlide(null) as string;
    expect(model.slides()).toEqual([{ id: made, name: null, hidden: false, layout: 'l1' }]);
  });
});

describe('boxes', () => {
  test('a text box, a shape, a line and a picture, each on top, each one step', () => {
    const { doc, model, actions, elementsOf } = modelOf();
    const text = actions.addText('s1', FRAME) as string;
    const shape = actions.addShape('s1', 'ellipse', [1.4, -2.6, 10, -4]) as string;
    const line = actions.addLine('s1', 'straight', FRAME, 'v') as string;
    const picture = { src: BLOB, width: 20, height: 10 };
    const image = actions.addImage('s1', picture, FRAME) as string;
    const again = actions.addImage('s1', picture, FRAME) as string;
    expect(model.page('s1')!.elements.map((element) => element.id).slice(2)).toEqual([text, shape, line, image, again]);
    expect(keysOf(elementsOf('s1').get(shape)!)).toMatchObject({ kind: 'shape', geom: 'ellipse', frame: [1, -3, 10, 0] });
    expect(keysOf(elementsOf('s1').get(line)!)).toMatchObject({ kind: 'line', geom: 'straight', flip: 'v' });
    expect(doc.getMap('images').size).toBe(1);
    expect(elementsOf('s1').get(image)!.get('image')).toBe(elementsOf('s1').get(again)!.get('image'));
    model.history.undo();
    model.history.undo();
    expect(model.page('s1')!.elements.map((element) => element.id).slice(2)).toEqual([text, shape, line]);
    // The entry of the picture stays: it is never taken back.
    expect(doc.getMap('images').size).toBe(1);
    expect(actions.addShape('s1', 'straight', FRAME)).toBeNull();
    expect(actions.addLine('s1', 'rect', FRAME, null)).toBeNull();
    expect(actions.addImage('s1', { src: 'https://example.org/a.png', width: 1, height: 1 }, FRAME)).toBeNull();
    expect(actions.addText('nothing', FRAME)).toBeNull();
    expect(actions.addText('s1', [NaN, 0, 1, 1])).toBeNull();
  });

  test('the first move of a placeholder writes its frame, with turn and flip only when it has them', () => {
    const { model, actions, elementsOf, sent } = modelOf();
    const shown = model.page('s1')!.elements[0];
    const title = elementsOf('s1').get(shown.id)!;
    const where = { frame: shown.frame, rot: 0, flip: null };
    const quiet = sent.length;
    actions.place('s1', new Map([[shown.id, where], ['nothing', where]]));
    expect([sent.length, title.has('frame')]).toEqual([quiet, false]);
    actions.place('s1', new Map([[shown.id, { ...where, frame: FRAME }]]));
    expect([title.get('frame'), title.has('rot'), title.has('flip')]).toEqual([[...FRAME], false, false]);
    actions.place('s1', new Map([[shown.id, { frame: FRAME, rot: -60_000, flip: 'hv' }]]));
    expect([title.get('rot'), title.get('flip')]).toEqual([21_540_000, 'hv']);
    actions.place('s1', new Map([[shown.id, { frame: FRAME, rot: 0, flip: null }]]));
    expect([title.has('rot'), title.has('flip')]).toEqual([false, false]);
    model.history.undo();
    model.history.undo();
    model.history.undo();
    expect(title.has('frame')).toBe(false);
    actions.place('s1', new Map([[shown.id, { frame: FRAME, rot: 60_000, flip: 'h' }]]));
    expect([title.get('rot'), title.get('flip')]).toEqual([60_000, 'h']);
  });

  test('several boxes move in one step', () => {
    const { model, actions, elementsOf } = modelOf();
    const a = actions.addText('s1', FRAME) as string;
    const b = actions.addText('s1', FRAME) as string;
    actions.place('s1', new Map([a, b].map((id) => [id, { frame: [0, 0, 5, 5] as const, rot: 0, flip: null }])));
    model.history.undo();
    expect([a, b].map((id) => elementsOf('s1').get(id)!.get('frame'))).toEqual([[...FRAME], [...FRAME]]);
  });

  test('a format sets what its kind has, and `null` deletes what may be absent', () => {
    const { model, actions, elementsOf, sent } = modelOf();
    const shape = actions.addShape('s1', 'rect', FRAME) as string;
    const line = actions.addLine('s1', 'straight', FRAME, null) as string;
    actions.format('s1', [shape, line], {
      fill: { type: 'none' }, ends: ['none', 'arrow'], vAlign: 'bottom', geom: 'bentConnector3', alt: 'Two\u0000\nlines', name: 'Box\n',
      link: { href: 'https://example.org' },
    });
    expect(keysOf(elementsOf('s1').get(shape)!)).toMatchObject({
      fill: { type: 'none' }, vAlign: 'bottom', geom: 'rect', alt: 'Two\nlines', name: 'Box', link: { href: 'https://example.org' },
    });
    expect(elementsOf('s1').get(shape)!.has('ends')).toBe(false);
    const found = elementsOf('s1').get(line)!;
    expect([found.get('geom'), found.get('ends'), found.has('fill'), found.has('link')]).toEqual(['bentConnector3', ['none', 'arrow'], false, false]);
    model.history.undo();
    expect([found.get('geom'), found.has('ends'), elementsOf('s1').get(shape)!.has('name')]).toEqual(['straight', false, false]);

    const held = elementsOf('s1').get(shape)!;
    actions.format('s1', [shape], { adjust: [5] });
    actions.format('s1', [shape], { geom: 'ellipse' });
    expect([held.get('geom'), held.has('adjust')]).toEqual(['ellipse', false]);
    actions.format('s1', [shape], { geom: 'rect', adjust: [7], stroke: null, fill: null });
    expect([held.get('adjust'), held.has('stroke'), held.has('fill')]).toEqual([[7], false, false]);
    const quiet = sent.length;
    // Required keys stay, a value outside its rule is left out, and the same value is not written again.
    actions.format('s1', [shape], { geom: null, vAlign: 'middle', alpha: 5, stroke: null, link: { href: 'javascript:x' } });
    actions.format('s1', [shape], {});
    actions.format('s1', ['nothing'], { fill: null });
    expect([sent.length, held.get('geom')]).toEqual([quiet, 'rect']);
  });

  test('a removed box is hidden, and comes back', () => {
    const { model, actions, elementsOf } = modelOf();
    const [title, sub] = model.page('s1')!.elements.map((element) => element.id);
    actions.remove('s1', [title, sub, 'nothing']);
    expect(model.page('s1')!.elements).toStrictEqual([]);
    expect(elementsOf('s1').get(title)!.get('deleted')).toBe(true);
    model.history.undo();
    expect(model.page('s1')!.elements).toHaveLength(2);
  });

  test('copies of boxes stand on top, moved by the offset, with their own ids and groups', () => {
    const { model, actions, elementsOf } = modelOf();
    const title = model.page('s1')!.elements[0];
    const shape = actions.addShape('s1', 'rect', FRAME) as string;
    elementsOf('s1').get(shape)!.set('group', 'g1');
    elementsOf('s1').get(title.id)!.set('group', 'g1');
    const made = actions.duplicate('s1', [shape, title.id], [10, 20]) as string[];
    expect(model.page('s1')!.elements.map((element) => element.id).slice(-2)).toEqual(made);
    const [first, second] = made.map((id) => elementsOf('s1').get(id)!);
    // The copies stand in the order of the page, the title first.
    expect(first.get('frame')).toEqual([title.frame[0] + 10, title.frame[1] + 20, title.frame[2], title.frame[3]]);
    expect(second.get('frame')).toEqual([110, 220, 3000, 4000]);
    expect([first.get('group') === second.get('group'), first.get('group') === 'g1']).toEqual([true, false]);
    model.history.undo();
    expect(model.page('s1')!.elements).toHaveLength(3);
    expect(actions.duplicate('s1', ['nothing'], [0, 0])).toEqual([]);
  });

  test('a copied table has new rows, columns and cells, and keeps its merge', () => {
    const doc = seededDoc();
    const table = new Y.Map<unknown>();
    const map = (values: Record<string, unknown>) => new Y.Map(Object.entries(values));
    for (const [key, value] of Object.entries({ kind: 'table', pos: 'x', frame: [0, 0, 9, 9], headerRow: true })) table.set(key, value);
    table.set('rows', map({ r1: map({ pos: 'A', size: 2 }), r2: map({ pos: 'B', size: 3 }), r3: map({ pos: 'C', size: 4, deleted: true }) }));
    table.set('cols', map({ c1: map({ pos: 'A', size: 5 }), c2: map({ pos: 'B', size: 6 }) }));
    table.set('cells', map({
      'r1:c1:n1': map({ body: bodyOf([{ content: ['first'] }]), spanTo: ['r3', 'c2'], fill: { type: 'none' } }),
      'r3:c1:n2': map({ body: bodyOf() }),
    }));
    ((doc.getMap<Shared>('pages').get('s1')!.get('elements')) as Y.Map<Shared>).set('grid', table);
    const { model, actions, elementsOf } = modelOf(doc);
    const [made] = actions.duplicate('s1', ['grid'], [1, 1]) as string[];
    const copy = elementsOf('s1').get(made)!;
    const [rows, cols, cells] = ['rows', 'cols', 'cells'].map((key) => copy.get(key) as Y.Map<Shared>);
    expect([rows.size, cols.size, cells.size, copy.get('headerRow')]).toEqual([2, 2, 1, true]);
    const [key, cell] = [...cells][0];
    const [row, col, nonce] = key.split(':');
    expect([rows.has(row), cols.has(col), [row, col, nonce].some((id) => ['r1', 'c1', 'n1'].includes(id))]).toEqual([true, true, false]);
    // The end of the merge was on a deleted row, so it is the row before it (R8).
    const [endRow, endCol] = cell.get('spanTo') as string[];
    expect([rows.get(endRow)!.get('size'), cols.get(endCol)!.get('size')]).toEqual([3, 6]);
    expect([cell.get('fill'), (cell.get('body') as Y.XmlFragment).toString()]).toEqual([{ type: 'none' }, '<paragraph>first</paragraph>']);
    model.history.undo();
    expect(model.page('s1')!.elements).toHaveLength(3);
  });

  test('what another person typed into my new slide is there after undo and redo', () => {
    const { doc, model, actions, pages, elementsOf } = modelOf();
    const made = actions.addSlide('s1', 'l2') as string;
    const theirs = copyOf(doc);
    const element = [...elementsOf(made).keys()][0];
    const body = ((theirs.getMap<Shared>('pages').get(made)!.get('elements') as Y.Map<Shared>).get(element)!.get('body')) as Y.XmlFragment;
    theirs.transact(() => (body.get(0) as Y.XmlElement).insert(0, [new Y.XmlText('theirs')]));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(doc)), 'remote');
    model.history.undo();
    expect([model.slides().length, pages.get(made)!.get('deleted')]).toEqual([1, true]);
    model.history.redo();
    expect((elementsOf(made).get(element)!.get('body') as Y.XmlFragment).toString()).toBe('<paragraph>theirs</paragraph>');
  });
});

describe('two that add at once', () => {
  test('both slides are there, at different positions', () => {
    const one = modelOf(seededDoc(), 1);
    const two = modelOf(seededDoc(), 2);
    const a = one.actions.addSlide('s1') as string;
    const b = two.actions.addSlide('s1') as string;
    Y.applyUpdate(two.doc, Y.encodeStateAsUpdate(one.doc), 'remote');
    expect(two.model.slides()).toHaveLength(3);
    expect(two.pages.get(a)!.get('pos')).not.toBe(two.pages.get(b)!.get('pos'));
  });
});
