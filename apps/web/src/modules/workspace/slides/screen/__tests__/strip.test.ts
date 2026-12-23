import { describe, expect, it } from 'bun:test';
import { EMPTY_STRIP, choose, follow, moveTarget, orderWords, press, type Strip } from '../strip';

const at = (open: string, order: string[], chosen = [open]): Strip => ({ open, chosen, anchor: open, order });
const abcd = ['a', 'b', 'c', 'd'];

describe('the open slide', () => {
  it('is the first one until one is chosen, and nothing in a deck without slides', () => {
    expect(follow(EMPTY_STRIP, abcd).open).toBe('a');
    expect(follow(at('a', ['a']), []).open).toBeNull();
    expect(follow(follow(at('a', ['a']), []), ['z']).chosen).toStrictEqual(['z']);
  });

  it('goes to the next live slide when it is deleted, else the one before', () => {
    expect(follow(at('b', abcd), ['a', 'd']).open).toBe('d');
    expect(follow(at('c', abcd), ['a', 'b']).open).toBe('b');
    expect(follow(at('b', abcd), ['a', 'c', 'd']).chosen).toStrictEqual(['c']);
  });

  it('stays by id when others move it, and the choice drops what is gone', () => {
    const held = at('b', abcd, ['b', 'c']);
    expect(follow(held, ['c', 'b', 'a'])).toMatchObject({ open: 'b', chosen: ['c', 'b'] });
    expect(follow(held, ['a', 'b'])).toMatchObject({ open: 'b', chosen: ['b'] });
    expect(follow(held, abcd)).toBe(held);
  });
});

describe('choosing', () => {
  const start = follow(EMPTY_STRIP, abcd);

  it('takes a range with Shift from where the choice began, and one more or less with Ctrl', () => {
    const range = press(press(start, 'b', {}), 'd', { shift: true });
    expect(range).toMatchObject({ open: 'd', chosen: ['b', 'c', 'd'], anchor: 'b' });
    expect(press(range, 'a', { shift: true }).chosen).toStrictEqual(['a', 'b']);
    const more = press(start, 'c', { toggle: true });
    expect(more).toMatchObject({ open: 'c', chosen: ['a', 'c'] });
    expect(press(more, 'c', { toggle: true })).toMatchObject({ open: 'a', chosen: ['a'] });
    expect(press(start, 'a', { toggle: true }).chosen).toStrictEqual(['a']);
  });

  it('keeps the slides in the order of the deck, whatever was made or copied', () => {
    expect(choose(start, ['d', 'b'])).toMatchObject({ open: 'd', chosen: ['b', 'd'] });
  });

  it('finds where a block of chosen slides moves, one step up or down', () => {
    expect(moveTarget(abcd, ['c'], -1)).toBe('b');
    expect(moveTarget(abcd, ['b', 'c'], 1)).toBeNull();
    expect(moveTarget(abcd, ['a'], 1)).toBe('c');
    expect(moveTarget(abcd, ['b', 'd'], -1)).toBe('a');
    expect(moveTarget(abcd, ['a'], -1)).toBeUndefined();
    expect(moveTarget(abcd, ['d'], 1)).toBeUndefined();
  });
});

describe('what is said of the order', () => {
  it('names what was added, removed or moved', () => {
    expect(orderWords(abcd, [...abcd, 'e'])).toBe('Slide added. 5 slides.');
    expect(orderWords(abcd, ['a'])).toBe('3 slides removed. 1 slide.');
    expect(orderWords(abcd, ['b', 'a', 'c', 'd'])).toBe('Slides moved.');
    expect(orderWords(abcd, ['a', 'b', 'c', 'e'])).toBe('Slide added. Slide removed. 4 slides.');
    expect(orderWords(abcd, [...abcd])).toBeNull();
  });
});
