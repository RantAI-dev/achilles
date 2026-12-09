import { describe, expect, it } from 'bun:test';
import { INITIAL_CALL_VIEW, callViewReducer, nextCorner, snapCorner, type CallViewState } from '../state/callView';

describe('callViewReducer', () => {
  it('starts floating at the bottom right', () => {
    expect(INITIAL_CALL_VIEW).toEqual({ mode: 'floating', corner: 'br' });
  });

  it('expands and minimizes without losing the corner', () => {
    const moved: CallViewState = { mode: 'floating', corner: 'tl' };
    const expanded = callViewReducer(moved, { type: 'expand' });
    expect(expanded).toEqual({ mode: 'expanded', corner: 'tl' });
    expect(callViewReducer(expanded, { type: 'minimize' })).toEqual(moved);
  });

  it('keeps the same object when nothing changes, so React skips the render', () => {
    const state = callViewReducer(INITIAL_CALL_VIEW, { type: 'corner', corner: 'br' });
    expect(state).toBe(INITIAL_CALL_VIEW);
    expect(callViewReducer(INITIAL_CALL_VIEW, { type: 'minimize' })).toBe(INITIAL_CALL_VIEW);
    expect(callViewReducer(INITIAL_CALL_VIEW, { type: 'reset' })).toBe(INITIAL_CALL_VIEW);
  });

  it('resets to the initial view for a new call', () => {
    const state = callViewReducer({ mode: 'expanded', corner: 'tr' }, { type: 'reset' });
    expect(state).toEqual(INITIAL_CALL_VIEW);
  });
});

describe('snapCorner', () => {
  it('picks the quadrant of the point', () => {
    expect(snapCorner(100, 100, 1000, 800)).toBe('tl');
    expect(snapCorner(900, 100, 1000, 800)).toBe('tr');
    expect(snapCorner(100, 700, 1000, 800)).toBe('bl');
    expect(snapCorner(900, 700, 1000, 800)).toBe('br');
  });

  it('puts the middle line on the right and bottom side', () => {
    expect(snapCorner(500, 400, 1000, 800)).toBe('br');
  });
});

describe('nextCorner', () => {
  it('moves to the neighbouring corner for each arrow key', () => {
    expect(nextCorner('br', 'ArrowLeft')).toBe('bl');
    expect(nextCorner('br', 'ArrowUp')).toBe('tr');
    expect(nextCorner('tl', 'ArrowRight')).toBe('tr');
    expect(nextCorner('tl', 'ArrowDown')).toBe('bl');
  });

  it('stays put at an edge and for other keys', () => {
    expect(nextCorner('bl', 'ArrowLeft')).toBe('bl');
    expect(nextCorner('tr', 'Enter')).toBe('tr');
  });
});
