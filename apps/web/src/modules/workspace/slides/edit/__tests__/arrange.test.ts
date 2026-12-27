import { describe, expect, it } from 'bun:test';
import type { Frame, SlideElement } from '../../deck';
import { shape } from '../../stage/__tests__/slideFixtures';
import { align, centreOnPage, distribute } from '../arrange';

const page = [1_000, 600] as const;
const box = (id: string, frame: Frame, over: Partial<SlideElement> = {}) => shape(id, { frame, ...(over as object) });
const at = (places: Record<string, { frame: Frame }>) => Object.fromEntries(Object.entries(places).map(([id, place]) => [id, place.frame.slice(0, 2)]));

const three = [box('a', [100, 100, 100, 50]), box('b', [250, 300, 200, 100]), box('c', [700, 200, 100, 100])];

describe('align', () => {
  it('lines several boxes up with the edge or middle of them all', () => {
    expect(at(align(three, 'left', page))).toStrictEqual({ a: [100, 100], b: [100, 300], c: [100, 200] });
    expect(at(align(three, 'center', page))).toStrictEqual({ a: [400, 100], b: [350, 300], c: [400, 200] });
    expect(at(align(three, 'right', page))).toStrictEqual({ a: [700, 100], b: [600, 300], c: [700, 200] });
    expect(at(align(three, 'top', page))).toStrictEqual({ a: [100, 100], b: [250, 100], c: [700, 100] });
    expect(at(align(three, 'middle', page))).toStrictEqual({ a: [100, 225], b: [250, 200], c: [700, 200] });
    expect(at(align(three, 'bottom', page))).toStrictEqual({ a: [100, 350], b: [250, 300], c: [700, 300] });
  });

  it('lines one box up with the slide', () => {
    const one = [three[0]!];
    expect(at(align(one, 'right', page))).toStrictEqual({ a: [900, 100] });
    expect(at(align(one, 'middle', page))).toStrictEqual({ a: [100, 275] });
  });

  it('takes a turned box by its outer frame', () => {
    // A quarter turn: what is seen is 40 wide and 200 high, around the same middle.
    const turned = box('t', [400, 200, 200, 40], { rot: 5_400_000 });
    expect(at(align([turned], 'left', page))).toStrictEqual({ t: [-80, 200] });
    expect(align([turned], 'left', page).t!.rot).toBe(5_400_000);
  });

  it('keeps the boxes of one group as they stand to each other', () => {
    const group = [box('a', [100, 100, 100, 50], { group: 'g' }), box('b', [300, 300, 100, 50], { group: 'g' })];
    expect(at(align(group, 'left', page))).toStrictEqual({ a: [0, 100], b: [200, 300] });
    expect(at(align([...group, three[2]!], 'right', page))).toStrictEqual({ a: [500, 100], b: [700, 300], c: [700, 200] });
  });
});

describe('even spacing', () => {
  it('leaves the outer two and makes the gaps between all alike', () => {
    expect(at(distribute(three, 'x'))).toStrictEqual({ a: [100, 100], b: [350, 300], c: [700, 200] });
    expect(at(distribute(three, 'y'))).toStrictEqual({ a: [100, 100], b: [250, 300], c: [700, 175] });
    expect(at(distribute([three[0]!, three[2]!, box('d', [120, 400, 20, 20])], 'y'))).toStrictEqual({ a: [100, 100], c: [700, 225], d: [120, 400] });
  });

  it('has nothing to do for two boxes, a group counting as one', () => {
    expect(distribute(three.slice(0, 2), 'x')).toStrictEqual({});
    const group = three.slice(0, 2).map((each) => ({ ...each, group: 'g' }));
    expect(distribute([...group, three[2]!], 'x')).toStrictEqual({});
  });
});

describe('centre on the slide', () => {
  it('moves the chosen ones together', () => {
    expect(at(centreOnPage(three, 'x', page))).toStrictEqual({ a: [150, 100], b: [300, 300], c: [750, 200] });
    expect(at(centreOnPage(three, 'y', page))).toStrictEqual({ a: [100, 150], b: [250, 350], c: [700, 250] });
  });
});
