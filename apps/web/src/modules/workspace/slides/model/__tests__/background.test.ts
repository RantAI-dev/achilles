// The background of one slide given to others: as it is written, and its absence too.
import { describe, expect, test } from 'bun:test';
import { modelOf, seededDoc, type Shared } from './modelOf';

const GRADIENT = { type: 'gradient', angle: 0, stops: [[0, { c: 'accent1' }], [100_000, { c: 'bg1', mod: 75_000 }]] } as const;

describe('one background for other slides', () => {
  test('is the same value, one step, and taken away where the source has none', () => {
    const { actions, history, pages } = modelOf();
    const other = actions.addSlide('s1', 'l6') as string;
    actions.setBackground(['s1'], GRADIENT);
    actions.copyBackground('s1', ['s1', other]);
    expect(pages.get(other)!.get('bg')).toStrictEqual(GRADIENT);
    history.undo();
    expect(pages.get(other)!.has('bg')).toBe(false);
    actions.setBackground([other], { type: 'none' });
    actions.setBackground(['s1'], null);
    actions.copyBackground('s1', [other]);
    expect(pages.get(other)!.has('bg')).toBe(false);
  });

  test('counts what the reader takes as none as none, and writes it nowhere', () => {
    // As another program may have left it: the places fall, so it is no gradient (R1).
    const start = seededDoc();
    start.getMap<Shared>('pages').get('s1')!.set('bg', { ...GRADIENT, stops: [GRADIENT.stops[1], GRADIENT.stops[0]] });
    const { actions, pages } = modelOf(start);
    const other = actions.addSlide('s1', 'l6') as string;
    actions.setBackground([other], GRADIENT);
    actions.copyBackground('s1', [other]);
    expect(pages.get(other)!.has('bg')).toBe(false);
  });
});
