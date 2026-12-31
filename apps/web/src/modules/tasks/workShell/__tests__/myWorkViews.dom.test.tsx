import { afterEach, describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { DEFAULT_VIEWS, useMyWorkViews } from '../myWorkViews';

const names = (r: { current: ReturnType<typeof useMyWorkViews> }) => r.current.views.map((v) => v.name);

describe('useMyWorkViews', () => {
  afterEach(() => localStorage.clear());

  it('adds, copies, renames and deletes views, and keeps them on this device', () => {
    const { result, unmount } = renderHook(() => useMyWorkViews('u1'));
    expect(names(result)).toEqual(DEFAULT_VIEWS.map((v) => v.name));

    act(() => void result.current.add('board'));
    expect(result.current.current.name).toBe('Board 2');
    expect(result.current.current.group).toBe('status');

    act(() => result.current.duplicate(result.current.current.id));
    expect(result.current.current.name).toBe('Board 2 copy');

    act(() => result.current.update(result.current.current.id, { name: 'Q4 board', projectId: 'p1' }));
    unmount();
    const again = renderHook(() => useMyWorkViews('u1')).result;
    expect(again.current.current).toMatchObject({ name: 'Q4 board', projectId: 'p1' });

    let undo = () => {};
    act(() => void (undo = again.current.remove(again.current.current.id)));
    expect(names(again)).not.toContain('Q4 board');
    expect(again.current.current.name).toBe('Board 2');
    act(() => undo());
    expect(again.current.current.name).toBe('Q4 board');
  });

  it('never deletes the last view and ignores views saved in a shape it does not know', () => {
    localStorage.setItem('achilles.myWork.views.u2', JSON.stringify({ views: [{ id: 'x', name: 'Only', type: 'table', projectId: null, group: 'due' }, { id: 'y', type: 'gallery' }], current: 'y' }));
    const { result } = renderHook(() => useMyWorkViews('u2'));
    expect(names(result)).toEqual(['Only']);
    act(() => void result.current.remove('x'));
    expect(names(result)).toEqual(['Only']);
  });
});
