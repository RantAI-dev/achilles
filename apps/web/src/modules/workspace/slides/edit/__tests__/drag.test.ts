import { describe, expect, it } from 'bun:test';
import { changed, dragged, lineEnds, type Mods } from '../drag';
import type { Item } from '../transform';

const item = (id: string, over: Partial<Item> = {}): Item => ({ id, frame: [0, 0, 100, 100], rot: 0, flipH: false, flipV: false, turns: true, ...over });
const free: Mods = { shift: false, alt: false, ctrl: false };
const guide = () => ({ dx: 3, dy: 0, lines: [] });

describe('a drag', () => {
  it('moves, keeping the axis with Shift, copying with Ctrl, and holding to guides unless Alt', () => {
    const at = (mods: Partial<Mods>) => dragged({ type: 'move' }, [item('a')], [50, 50], [70, 55], { ...free, ...mods }, guide);
    expect(at({})).toMatchObject({ places: { a: { frame: [23, 5, 100, 100] } }, copy: false });
    expect(at({ alt: true }).places.a.frame).toEqual([20, 5, 100, 100]);
    expect(at({ shift: true }).places.a.frame).toEqual([23, 0, 100, 100]);
    expect(at({ ctrl: true }).copy).toBe(true);
  });

  it('sizes by a handle, keeping the ratio with Shift and the middle with Ctrl', () => {
    const at = (mods: Partial<Mods>) => dragged({ type: 'resize', handle: 'se' }, [item('a')], [100, 100], [120, 140], { ...free, ...mods }, guide);
    expect(at({}).places.a.frame).toEqual([0, 0, 120, 140]);
    expect(at({ shift: true }).places.a.frame).toEqual([0, 0, 140, 140]);
    expect(at({ ctrl: true })).toMatchObject({ places: { a: { frame: [-20, -40, 140, 180] } }, copy: false });
  });

  it('turns by the angle the pointer goes round the middle, with Shift in steps of 15 degrees', () => {
    const at = (to: [number, number], mods: Partial<Mods> = {}) => dragged({ type: 'turn' }, [item('a')], [50, -50], to, { ...free, ...mods }).places.a.rot;
    expect(at([150, 50])).toBe(90 * 60_000);
    expect(at([-50, 50])).toBe(270 * 60_000);
    expect(at([80, -40], { shift: true })).toBe(15 * 60_000);
  });

  it('drags one end of a line, the other staying', () => {
    const line = item('l', { frame: [100, 100, 200, 0] });
    const at = (end: 0 | 1, by: [number, number], mods: Partial<Mods> = {}) =>
      dragged({ type: 'end', end }, [line], [0, 0], by, { ...free, ...mods }).places.l;
    expect(at(1, [0, 50])).toEqual({ frame: [100, 100, 200, 50], rot: 0, flip: null });
    expect(at(1, [-300, 0])).toEqual({ frame: [0, 100, 100, 0], rot: 0, flip: 'h' });
    expect(at(0, [50, 40])).toEqual({ frame: [150, 100, 150, 40], rot: 0, flip: 'v' });
    // The nearest multiple of 15 degrees, at the length the pointer gave.
    expect(at(1, [0, 190], { shift: true }).frame).toEqual([100, 100, 195, 195]);
  });

  it('gives a turned or mirrored line its ends on the page', () => {
    expect(lineEnds(item('l', { frame: [0, 0, 100, 0], rot: 90 * 60_000 })).map((end) => end.map(Math.round))).toEqual([[50, -50], [50, 50]]);
    expect(lineEnds(item('l', { flipH: true }))).toEqual([[100, 0], [0, 100]]);
  });

  it('knows whether anything changed', () => {
    const items = [item('a')];
    expect(changed(items, dragged({ type: 'move' }, items, [5, 5], [5, 5], free).places)).toBe(false);
    expect(changed(items, dragged({ type: 'move' }, items, [5, 5], [6, 5], free).places)).toBe(true);
    expect(changed(items, {})).toBe(false);
  });
});
