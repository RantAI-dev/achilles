// Rule R6, step by step. The expected colours were worked out apart from the code.
import { describe, expect, test } from 'bun:test';
import { colorMapper, resolveColor } from '../color';
import { FALLBACK_COLORS } from '../defaults';
import type { ColorValue } from '../styleValues';

const theme = { colors: FALLBACK_COLORS, map: colorMapper([]) };
const hex = (value: ColorValue) => resolveColor(value, theme).hex;

describe('each step alone', () => {
  test('tint and shade work on linear parts', () => {
    expect(hex({ c: '#000000', tint: 50_000 })).toBe('#bcbcbc');
    expect(hex({ c: '#FFFFFF', shade: 50_000 })).toBe('#bcbcbc');
    expect(hex({ c: '#4472C4', tint: 40_000 })).toBe('#cfd5ea');
    expect(hex({ c: '#4472C4', shade: 80_000 })).toBe('#3d67b1');
    expect(hex({ c: '#123456', tint: 100_000, shade: 100_000 })).toBe('#123456');
  });

  test('mod and off change the lightness, and a half goes up', () => {
    expect(hex({ c: '#4472C4', mod: 75_000 })).toBe('#2f5597');
    expect(hex({ c: '#4472C4', off: 25_000 })).toBe('#a5bbe3');
    expect(hex({ c: '#ff0000', mod: 50_000 })).toBe('#800000');
    expect(hex({ c: '#808080', off: 100_000 })).toBe('#ffffff');
    expect(hex({ c: '#000000', off: -100_000 })).toBe('#000000');
  });

  test('alpha is the share that is left, all of it without one', () => {
    expect(resolveColor({ c: '#000000' }, theme)).toEqual({ hex: '#000000', alpha: 100_000 });
    expect(resolveColor({ c: '#000000', alpha: 25_000 }, theme)).toEqual({ hex: '#000000', alpha: 25_000 });
  });

  test('all together, in that order', () => {
    expect(resolveColor({ c: '#4472C4', alpha: 1, off: 10_000, mod: 60_000, shade: 80_000, tint: 40_000 }, theme)).toEqual({ hex: '#7985a9', alpha: 1 });
    expect(hex({ c: '#4472C4', mod: 75_000, off: 25_000 })).toBe('#7395d3');
  });
});

describe('theme names', () => {
  test('without a colour map the four names go to the dark and light ones', () => {
    for (const [name, to] of [['bg1', 'lt1'], ['tx1', 'dk1'], ['bg2', 'lt2'], ['tx2', 'dk2'], ['accent3', 'accent3'], ['dk2', 'dk2']] as const) {
      expect(hex({ c: name })).toBe(FALLBACK_COLORS[to].toLowerCase());
    }
  });

  test('a name goes through one map, the nearest of the three, name by name', () => {
    // The slide's map comes first, then the layout's, then the master's.
    const map = colorMapper([{ bg1: 'accent1' }, { bg1: 'accent2', tx1: 'accent3' }, { tx1: 'accent4', tx2: 'accent5' }]);
    const at = (c: string) => resolveColor({ c }, { colors: FALLBACK_COLORS, map }).hex;
    expect(at('bg1')).toBe(FALLBACK_COLORS.accent1.toLowerCase());
    expect(at('tx1')).toBe(FALLBACK_COLORS.accent3.toLowerCase());
    expect(at('tx2')).toBe(FALLBACK_COLORS.accent5.toLowerCase());
    expect(at('bg2')).toBe(FALLBACK_COLORS.lt2.toLowerCase());
  });

  test('a mapped name is not mapped again', () => {
    const map = colorMapper([{ accent1: 'accent2', accent2: 'accent3' }]);
    expect(resolveColor({ c: 'accent1' }, { colors: FALLBACK_COLORS, map }).hex).toBe(FALLBACK_COLORS.accent2.toLowerCase());
  });
});
