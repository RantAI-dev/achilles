import { describe, expect, it } from 'bun:test';
import { avoidCallCorner } from '../state/callWindowCorner';
import type { CallCorner } from '../state/callView';

const CORNERS: CallCorner[] = ['tl', 'tr', 'bl', 'br'];

describe('avoidCallCorner', () => {
  it('keeps the preferred corner while no call window is floating', () => {
    for (const corner of CORNERS) {
      expect(avoidCallCorner(corner, null, false)).toBe(corner);
      expect(avoidCallCorner(corner, null, true)).toBe(corner);
    }
  });

  it('keeps the preferred corner when the call window sits elsewhere', () => {
    expect(avoidCallCorner('br', 'tl', false)).toBe('br');
    expect(avoidCallCorner('br', 'tl', true)).toBe('br');
    expect(avoidCallCorner('tl', 'br', false)).toBe('tl');
    expect(avoidCallCorner('tl', 'br', true)).toBe('tl');
  });

  it('flips horizontally on wide screens when the corners match', () => {
    expect(avoidCallCorner('br', 'br', false)).toBe('bl');
    expect(avoidCallCorner('bl', 'bl', false)).toBe('br');
    expect(avoidCallCorner('tr', 'tr', false)).toBe('tl');
    expect(avoidCallCorner('tl', 'tl', false)).toBe('tr');
  });

  it('flips vertically on narrow screens when the corners match', () => {
    expect(avoidCallCorner('br', 'br', true)).toBe('tr');
    expect(avoidCallCorner('tr', 'tr', true)).toBe('br');
    expect(avoidCallCorner('bl', 'bl', true)).toBe('tl');
    expect(avoidCallCorner('tl', 'tl', true)).toBe('bl');
  });
});
