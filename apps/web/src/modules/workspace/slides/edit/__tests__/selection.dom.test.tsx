import { describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { shape } from '../../stage/__tests__/slideFixtures';
import { inBox, pressed, released, useSelection } from '../selection';

const lone = { id: 'a', ids: ['a'] };
const member = { id: 'g1', ids: ['g1', 'g2', 'g3'] };

describe('a press on a box', () => {
  it('selects it, and its whole group', () => {
    expect(pressed([], lone, false)).toEqual(['a']);
    expect(pressed(['b'], member, false)).toEqual(['g1', 'g2', 'g3']);
  });

  it('keeps a selection it is part of, so that all of it can be dragged', () => {
    expect(pressed(['a', 'b'], lone, false)).toEqual(['a', 'b']);
  });

  it('adds with Shift, and takes away again', () => {
    expect(pressed(['b'], lone, true)).toEqual(['b', 'a']);
    expect(pressed(['b', 'a'], lone, true)).toEqual(['b']);
    expect(pressed(['a'], member, true)).toEqual(['a', 'g1', 'g2', 'g3']);
    expect(pressed(['a', 'g1', 'g2', 'g3'], member, true)).toEqual(['a']);
  });

  it('stays inside a group once in it', () => {
    expect(pressed(['g2'], member, false)).toEqual(['g1']);
  });
});

describe('a release without a drag', () => {
  it('goes into a selected group on the second click', () => {
    expect(released(['g1', 'g2', 'g3'], member)).toEqual(['g1']);
    expect(released(['g1'], member)).toEqual(['g1']);
  });

  it('leaves one of several', () => {
    expect(released(['a', 'b'], lone)).toEqual(['a']);
    expect(released(['b', 'g1', 'g2', 'g3'], member)).toEqual(['g1', 'g2', 'g3']);
  });

  it('keeps what the press has newly selected', () => {
    expect(released([], lone)).toEqual(['a']);
    expect(released(['b'], member)).toEqual(['g1', 'g2', 'g3']);
  });
});

describe('a box drawn from an empty place', () => {
  const at = (id: string, x: number, over = {}) => shape(id, { frame: [x, 0, 100, 100], ...over });

  it('takes what it touches, in drawing order', () => {
    const boxes = [at('a', 0), at('b', 200), at('c', 400)];
    expect(inBox(boxes, [100, 50, 100, 10])).toEqual(['a', 'b']);
    expect(inBox(boxes, [101, 101, 500, 10])).toEqual([]);
  });

  it('goes by the turned outline, not by the bounds', () => {
    const turned = [shape('t', { frame: [0, 0, 100, 100], rot: 45 * 60_000 })];
    expect(inBox(turned, [-20, -20, 25, 25])).toEqual([]);
    expect(inBox(turned, [-20, 45, 25, 10])).toEqual(['t']);
  });

  it('takes the whole group of what it touches', () => {
    expect(inBox([at('a', 0, { group: 'g' }), at('b', 900, { group: 'g' })], [0, 0, 10, 10])).toEqual(['a', 'b']);
  });
});

describe('useSelection', () => {
  const hook = () =>
    renderHook(({ page, live }: { page: string; live: string[] }) => useSelection(page, live), { initialProps: { page: 'p1', live: ['a', 'b'] } });

  it('holds what was selected, drops what is gone and clears on another page', () => {
    const { result, rerender } = hook();
    act(() => result.current[1](['a', 'b']));
    expect(result.current[0]).toEqual(['a', 'b']);
    rerender({ page: 'p1', live: ['b'] });
    expect(result.current[0]).toEqual(['b']);
    // What comes back is not selected again.
    rerender({ page: 'p1', live: ['a', 'b'] });
    expect(result.current[0]).toEqual(['b']);
    rerender({ page: 'p2', live: ['a', 'b'] });
    expect(result.current[0]).toEqual([]);
    rerender({ page: 'p1', live: ['a', 'b'] });
    expect(result.current[0]).toEqual([]);
  });
});
