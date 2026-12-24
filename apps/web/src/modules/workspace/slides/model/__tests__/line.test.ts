// A change of one part of the outline of several boxes: each keeps the rest of its own, in one step.
import { describe, expect, test } from 'bun:test';
import { elementOf } from './docOf';
import { modelOf, seededDoc, type Shared } from './modelOf';
import type * as Y from 'yjs';

const FRAME = [100, 200, 3000, 4000];

function opened(boxes: Record<string, Record<string, unknown>>) {
  const start = seededDoc();
  const elements = start.getMap<Shared>('pages').get('s1')!.get('elements') as Y.Map<Shared>;
  Object.entries(boxes).forEach(([id, keys], at) => elements.set(id, elementOf({ pos: `W${at + 1}`, frame: [...FRAME], ...keys })));
  const made = modelOf(start);
  const key = (id: string, name: string) => made.elementsOf('s1').get(id)!.get(name);
  return { ...made, key };
}

const RED = { type: 'solid', color: { c: 'accent2', mod: 50_000 }, width: 25_400, dash: 'dot' };

describe('a part of the outline', () => {
  test('is set on each box, which keeps the rest of its own, as one step', () => {
    const { actions, history, key } = opened({
      a: { kind: 'shape', geom: 'rect', stroke: RED },
      b: { kind: 'shape', geom: 'rect' },
      t: { kind: 'table', rows: {}, cols: {}, cells: {} },
    });
    actions.setLine('s1', ['a', 'b', 't'], { width: 38_100 });
    expect(key('a', 'stroke')).toStrictEqual({ ...RED, width: 38_100 });
    expect(key('b', 'stroke')).toStrictEqual({ type: 'solid', color: { c: 'tx1' }, width: 38_100 });
    expect(key('t', 'stroke')).toBeUndefined();
    history.undo();
    expect([key('a', 'stroke'), key('b', 'stroke')]).toStrictEqual([RED, undefined]);
  });

  test('keeps an outline taken from the layout as the layout has it, theme colour and all', () => {
    const start = seededDoc();
    const pages = start.getMap<Shared>('pages');
    const elements = (page: string) => [...(pages.get(page)!.get('elements') as Y.Map<Shared>)];
    const [id, box] = elements('s1').find(([, map]) => map.get('ph'))!;
    const color = { c: 'accent1', tint: 50_000, alpha: 40_000 };
    const [, above] = elements(pages.get('s1')!.get('parent') as string).find(([, map]) => String(map.get('ph')) === String(box.get('ph')))!;
    above.set('stroke', { type: 'solid', color, width: 25_400, dash: 'dot' });
    const made = modelOf(start);
    made.actions.setLine('s1', [id], { width: 38_100 });
    expect(made.elementsOf('s1').get(id)!.get('stroke')).toStrictEqual({ type: 'solid', color, width: 38_100, dash: 'dot' });
  });

  test('takes a colour or a dash, a solid dash being none, and the outline away', () => {
    const { actions, key, sent } = opened({ a: { kind: 'shape', geom: 'rect', stroke: RED } });
    actions.setLine('s1', ['a'], { color: { c: '#112233' }, dash: 'solid' });
    expect(key('a', 'stroke')).toStrictEqual({ type: 'solid', color: { c: '#112233' }, width: 25_400 });
    const before = sent.length;
    actions.setLine('s1', ['a'], { dash: 'solid' });
    expect(sent.length).toBe(before);
    actions.setLine('s1', ['a'], { none: true });
    expect(key('a', 'stroke')).toStrictEqual({ type: 'none' });
  });

  test('sets one end of lines, the other staying, and no end on a shape', () => {
    const { actions, key } = opened({
      a: { kind: 'line', geom: 'straight', ends: ['oval', 'none'] },
      b: { kind: 'line', geom: 'straight' },
      s: { kind: 'shape', geom: 'rect' },
    });
    actions.setLine('s1', ['a', 'b', 's'], { end: 'arrow' });
    expect(key('a', 'ends')).toStrictEqual(['oval', 'arrow']);
    expect(key('b', 'ends')).toStrictEqual(['none', 'arrow']);
    expect([key('s', 'ends'), key('s', 'stroke')]).toStrictEqual([undefined, undefined]);
  });
});
