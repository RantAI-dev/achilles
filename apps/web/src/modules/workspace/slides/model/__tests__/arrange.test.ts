// Which box lies above which, and groups.
import { describe, expect, test } from 'bun:test';
import { elementOf } from './docOf';
import { modelOf, seededDoc, type Shared } from './modelOf';
import type * as Y from 'yjs';

const FRAME = [100, 200, 3000, 4000] as const;

/** A model over a slide with `count` shapes and nothing else, the first at the bottom. */
function boxes(count: number) {
  const made = modelOf();
  const slide = made.actions.addSlide('s1', 'l6') as string;
  const ids = Array.from({ length: count }, () => made.actions.addShape(slide, 'rect', FRAME) as string);
  const names = new Map(ids.map((id, at) => [id, 'abcdefgh'[at]]));
  /** The shapes from the bottom up, by the letters they were added under. */
  const order = () => made.model.page(slide)!.elements.filter((found) => found.from === 'slide').map((found) => names.get(found.id) ?? '?').join('');
  const pos = () => ids.map((id) => made.elementsOf(slide).get(id)!.get('pos') as string);
  const groups = () => ids.map((id) => made.elementsOf(slide).get(id)!.get('group') as string | undefined);
  const chosen = (letters: string) => [...letters].map((letter) => ids['abcdefgh'.indexOf(letter)]);
  return { ...made, slide, ids, order, pos, groups, chosen };
}

describe('the order of boxes', () => {
  const cases: [string, 'front' | 'back' | 'forward' | 'backward', string][] = [
    ['a', 'front', 'bcda'],
    ['d', 'back', 'dabc'],
    ['a', 'forward', 'bacd'],
    ['d', 'backward', 'abdc'],
    ['ac', 'front', 'bdac'],
    ['bd', 'front', 'acbd'],
    ['bd', 'back', 'bdac'],
    ['ac', 'back', 'acbd'],
    ['ac', 'forward', 'badc'],
    ['ab', 'forward', 'cabd'],
    ['ad', 'forward', 'bacd'],
    ['cd', 'backward', 'acdb'],
    ['bd', 'backward', 'badc'],
  ];
  for (const [letters, how, after] of cases) {
    test(`${letters} ${how} gives ${after}, in one step`, () => {
      const { actions, history, slide, order, chosen } = boxes(4);
      actions.order(slide, chosen(letters), how);
      expect(order()).toBe(after);
      history.undo();
      expect(order()).toBe('abcd');
      history.redo();
      expect(order()).toBe(after);
    });
  }

  test('a box that was not moved keeps its position', () => {
    const { actions, slide, pos, chosen } = boxes(4);
    const before = pos();
    actions.order(slide, chosen('bd'), 'front');
    const after = pos();
    expect(after.map((value, at) => value === before[at])).toEqual([true, false, true, true]);
  });

  test('what is in its place already is not written', () => {
    const { actions, history, slide, sent, chosen } = boxes(4);
    history.cut();
    const written = sent.length;
    actions.order(slide, chosen('cd'), 'front');
    actions.order(slide, chosen('d'), 'forward');
    actions.order(slide, chosen('ab'), 'back');
    actions.order(slide, chosen('a'), 'backward');
    actions.order(slide, chosen('abcd'), 'front');
    actions.order(slide, ['nothing'], 'front');
    actions.order('nothing', chosen('a'), 'front');
    expect(sent.length).toBe(written);
  });

  test('a step goes past the next box that is shown', () => {
    const { doc, actions, slide, order, chosen, elementsOf } = boxes(3);
    actions.remove(slide, chosen('b'));
    // A kind this reader does not know is not on the page either. It comes from another client.
    doc.transact(() => elementsOf(slide).set('later', elementOf({ kind: 'chart', pos: 'z' }) as Shared), 'remote');
    actions.order(slide, chosen('a'), 'forward');
    expect(order()).toBe('ca');
    actions.order(slide, chosen('a'), 'backward');
    expect(order()).toBe('ac');
  });

  test('boxes at one position make room for what goes between them', () => {
    const doc = seededDoc();
    const elements = doc.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
    for (const id of ['x', 'y', 'z']) elements.set(id, elementOf({ kind: 'line', pos: 'V', frame: [...FRAME] }) as Shared);
    const { model, actions } = modelOf(doc);
    const order = () => model.page('s1')!.elements.map((found) => found.id).filter((id) => id.length === 1);
    expect(order()).toEqual(['x', 'y', 'z']);
    actions.order('s1', ['x'], 'forward');
    expect(order()).toEqual(['y', 'x', 'z']);
    actions.order('s1', ['z'], 'backward');
    expect(order()).toEqual(['y', 'z', 'x']);
  });
});

describe('groups', () => {
  test('boxes grouped share an id, in one step', () => {
    const { model, actions, history, slide, groups, chosen } = boxes(3);
    const group = actions.group(slide, chosen('ac')) as string;
    expect(groups()).toEqual([group, undefined, group]);
    expect(model.page(slide)!.elements.filter((found) => found.group === group)).toHaveLength(2);
    history.undo();
    expect(groups()).toEqual([undefined, undefined, undefined]);
  });

  test('grouping boxes of two groups makes one of all their boxes', () => {
    const { actions, slide, groups, chosen } = boxes(5);
    const one = actions.group(slide, chosen('ab')) as string;
    const two = actions.group(slide, chosen('cd')) as string;
    const both = actions.group(slide, chosen('ace')) as string;
    expect([one === two, both === one, both === two]).toEqual([false, false, false]);
    expect(groups()).toEqual([both, both, both, both, both]);
  });

  test('a group of what is one already, or of one box, is not written', () => {
    const { actions, history, slide, sent, chosen } = boxes(3);
    actions.group(slide, chosen('ab'));
    history.cut();
    const written = sent.length;
    expect(actions.group(slide, chosen('ab'))).toBeNull();
    expect(actions.group(slide, chosen('a'))).toBeNull();
    expect(actions.group(slide, chosen('c'))).toBeNull();
    expect(actions.group(slide, [])).toBeNull();
    actions.ungroup(slide, chosen('c'));
    expect(sent.length).toBe(written);
  });

  test('ungrouping one box of a group ends the whole group, and only that one', () => {
    const { actions, history, slide, groups, chosen } = boxes(4);
    const one = actions.group(slide, chosen('ab'));
    const two = actions.group(slide, chosen('cd'));
    history.cut();
    actions.ungroup(slide, chosen('a'));
    expect(groups()).toEqual([undefined, undefined, two, two]);
    history.undo();
    expect(groups()).toEqual([one, one, two, two]);
  });

  test('a copy of a group is a group of its own', () => {
    const { model, actions, slide, chosen } = boxes(2);
    const group = actions.group(slide, chosen('ab'));
    const copies = actions.duplicate(slide, chosen('ab'), [1, 1]) as string[];
    const held = model.page(slide)!.elements.filter((found) => copies.includes(found.id)).map((found) => found.group);
    expect([held.length, held[0] === held[1], held[0] === group, held[0] === null]).toEqual([2, true, false, false]);
  });
});
