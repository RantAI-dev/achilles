import { describe, expect, it } from 'bun:test';
import { contrast, parseColor, shownColor } from '../readable';

const light = { background: 'oklch(1 0 0)', foreground: 'oklch(0.148 0.004 228.8)' };
const dark = { background: '#141414', foreground: '#ededed' };

describe('parseColor', () => {
  it('reads the forms the theme and the style table use', () => {
    expect(parseColor('#FF8000')).toEqual([255, 128, 0]);
    expect(parseColor('#fff')).toEqual([255, 255, 255]);
    expect(parseColor('rgb(17 17 17 / 0.5)')).toEqual([17, 17, 17]);
    expect(parseColor('rgba(17, 17, 17, 0.5)')).toEqual([17, 17, 17]);
    expect(parseColor('oklch(1 0 0)')).toEqual([255, 255, 255]);
    expect(parseColor('oklch(0% 0 0 / 10%)')).toEqual([0, 0, 0]);
    expect(parseColor('oklch(0.6279 0.2577 29.23)')).toEqual([255, 0, 0]);
    expect(parseColor('rebeccapurple')).toBeNull();
  });

  it('gives the WCAG ratio', () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrast([255, 255, 255], [255, 255, 255])).toBeCloseTo(1, 5);
  });
});

describe('shownColor', () => {
  it('uses the normal text colour when the cell has none', () => {
    expect(shownColor(undefined, undefined, light)).toBe(light.foreground);
    expect(shownColor(undefined, undefined, dark)).toBe('#ededed');
  });

  it('picks black or white on a fill by contrast, in either theme', () => {
    for (const theme of [light, dark]) {
      expect(shownColor(undefined, '#FFF2CC', theme)).toBe('#000000');
      expect(shownColor(undefined, '#1F3864', theme)).toBe('#FFFFFF');
    }
  });

  it('keeps a colour that reads', () => {
    expect(shownColor('#FF0000', undefined, light)).toBe('#FF0000');
    expect(shownColor('#FF0000', undefined, dark)).toBe('#FF0000');
    expect(shownColor('#FFFFFF', '#1F3864', light)).toBe('#FFFFFF');
  });

  it('replaces a colour that does not read on what is behind it', () => {
    expect(shownColor('#000000', undefined, dark)).toBe('#ededed');
    expect(shownColor('#FFFFFF', undefined, light)).toBe(light.foreground);
    expect(shownColor('#FFFFFF', '#FFF2CC', dark)).toBe('#000000');
  });
});
