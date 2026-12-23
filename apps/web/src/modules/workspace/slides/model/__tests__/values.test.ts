// Rule R1: a value of a wrong type or out of range reads as absent, and nothing throws.
import { describe, expect, test } from 'bun:test';
import {
  adjust, colorMap, colorScheme, crop, ends, fit, fonts, frame, imageEntry, placeholder, slideSize, spanTo, transition,
} from '../keyValues';
import { color, fill, levels, line, link } from '../styleValues';
import { alt, font, hrefAllowed, id, name, position, record, whole } from '../values';

const BLOB = '/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const HOSTILE: unknown[] = [undefined, null, true, -1, 1.5, NaN, Infinity, '', 'x', [], [1], {}, { a: 1 }, new Uint8Array(3), 1n];

describe('plain values', () => {
  test('a whole number is in its range or absent', () => {
    expect(whole(5, 0, 8)).toBe(5);
    expect(whole(8, 0, 8)).toBe(8);
    for (const wrong of [9, -1, 1.5, NaN, Infinity, '5', 5n, null]) expect(whole(wrong, 0, 8)).toBe(null);
    expect(Object.is(whole(-0, 0, 8), 0)).toBe(true);
  });

  test('only a plain object is a map', () => {
    expect(record({ a: 1 })).toEqual({ a: 1 });
    for (const wrong of [null, [], new Uint8Array(1), 'a', 1, Object.create({ a: 1 })]) expect(record(wrong)).toBe(null);
  });

  test('ids, positions and names', () => {
    expect(id('a_-Z9')).toBe('a_-Z9');
    for (const wrong of ['', 'a'.repeat(17), 'a:b', 'é', 1]) expect(id(wrong)).toBe(null);
    expect(position('a1')).toBe('a1');
    for (const wrong of ['', 'a0', '0', 'a-', 'a'.repeat(257)]) expect(position(wrong)).toBe(null);
    expect(name('A name')).toBe('A name');
    expect(name('x'.repeat(256))).toBe(null);
    expect(name('a\nb')).toBe(null);
    expect(name('a\u0085b')).toBe(null);
    expect(alt('a\nb')).toBe('a\nb');
    expect(alt('a\tb')).toBe(null);
    expect(alt('x'.repeat(1025))).toBe(null);
    expect(font('+minor')).toBe('+minor');
    expect(font('x'.repeat(65))).toBe(null);
  });

  test('a link URL follows the rule of Docs', () => {
    for (const good of ['https://example.com/a', '  https://example.com  ', '/docs/1', '#frag', 'mailto:a@b.c', 'tel:+62', 'HTTP://x']) {
      expect(hrefAllowed(good)).toBe(true);
    }
    for (const bad of [
      '//evil.com', '/\\evil.com', '/\t/evil.com', '\\\\evil.com', 'JaVa\tScript:alert(1)', 'example.com', 'ftp://x.com',
      'data:text/html,x', 'https://', 'https:///path', '', 'https://exa\u0007mple.com', 'mailto:', `https://${'a'.repeat(2048)}`,
    ]) {
      expect(hrefAllowed(bad)).toBe(false);
    }
  });
});

describe('style values', () => {
  test('a colour has a base and changes in range', () => {
    expect(color({ c: '#AbCdEf', tint: 1, shade: 2, alpha: 3, mod: 1_000_000, off: -100_000 })).toEqual({
      c: '#AbCdEf', tint: 1, shade: 2, alpha: 3, mod: 1_000_000, off: -100_000,
    });
    expect(color({ c: 'bg1' })).toEqual({ c: 'bg1' });
    for (const wrong of [{ c: '#abc' }, { c: 'red' }, { c: '#000000', tint: 100_001 }, { c: '#000000', off: 'a' }, {}]) {
      expect(color(wrong)).toBe(null);
    }
  });

  test('a fill has the keys of its type', () => {
    expect(fill({ type: 'none' })).toEqual({ type: 'none' });
    expect(fill({ type: 'solid', color: { c: 'accent1' } })).toEqual({ type: 'solid', color: { c: 'accent1' } });
    const stops = [[0, { c: '#000000' }], [100_000, { c: '#ffffff' }]];
    expect(fill({ type: 'gradient', angle: 0, stops })).toEqual({ type: 'gradient', angle: 0, stops: stops as never });
    expect(fill({ type: 'image', image: 'i1' })).toEqual({ type: 'image', image: 'i1' });
    expect(fill({ type: 'gradient', angle: 0, stops: [stops[1], stops[0]] })).toBe(null);
    expect(fill({ type: 'gradient', angle: 0, stops: [stops[0]] })).toBe(null);
    expect(fill({ type: 'gradient', angle: 0, stops: Array.from({ length: 11 }, () => stops[0]) })).toBe(null);
    expect(fill({ type: 'solid' })).toBe(null);
    expect(fill({ type: 'image', image: 'i1', mode: 'zoom' })).toBe(null);
  });

  test('a line style and a link', () => {
    expect(line({ type: 'none' })).toEqual({ type: 'none' });
    expect(line({ type: 'solid', color: { c: 'tx1' }, width: 0, dash: 'dot' })).toEqual({ type: 'solid', color: { c: 'tx1' }, width: 0, dash: 'dot' });
    expect(line({ type: 'solid', color: { c: 'tx1' }, width: 20_116_801 })).toBe(null);
    expect(link({ href: '#a' })).toEqual({ href: '#a' });
    expect(link({ page: 'p1' })).toEqual({ page: 'p1' });
    expect(link({ page: 'p1', href: '#a' })).toBe(null);
    expect(link({ href: 'javascript:1' })).toBe(null);
  });

  test('level styles are whole or absent', () => {
    const levelsOfTwo = [{ size: 2000, bold: false, list: 'bullet' }, {}] as const;
    expect(levels(levelsOfTwo)).toEqual([...levelsOfTwo]);
    for (const bad of [{ size: 1 }, { font: null }, { later: 1 }, { level: 1 }, { start: 2 }, 5]) {
      expect(levels([{ size: 2000 }, bad])).toBe(null);
    }
    expect(levels([])).toBe(null);
    expect(levels(Array.from({ length: 10 }, () => ({})))).toBe(null);
  });

  test('a value with one key too many is absent as a whole', () => {
    const paint = { c: 'tx1' };
    const stops = [[0, paint], [100_000, paint]];
    expect(color({ c: 'dk1', later: 1 })).toBe(null);
    for (const wrong of [
      { type: 'none', color: paint }, { type: 'solid', color: paint, angle: 0 }, { type: 'gradient', angle: 0, stops, mode: 'tile' },
      { type: 'image', image: 'i1', color: paint }, { type: 'solid', color: paint, later: 1 },
    ]) {
      expect(fill(wrong)).toBe(null);
    }
    expect(line({ type: 'none', width: 0 })).toBe(null);
    expect(line({ type: 'solid', color: paint, width: 1, later: 1 })).toBe(null);
    expect(link({ href: '#a', later: 1 })).toBe(null);
  });
});

describe('other keys', () => {
  test('tuples and lists are counted and in range', () => {
    expect(frame([-51_206_400, 0, 0, 51_206_400])).toEqual([-51_206_400, 0, 0, 51_206_400]);
    expect(frame([0, 0, -1, 1])).toBe(null);
    expect(frame([0, 0, 1])).toBe(null);
    expect(crop([-1_000_000, 0, 100_000, 0])).not.toBe(null);
    expect(crop([50_000, 0, 50_000, 0])).toBe(null);
    expect(placeholder(['body', 4_294_967_295])).toEqual(['body', 4_294_967_295]);
    expect(placeholder(['chart', 0])).toBe(null);
    expect(adjust([-2_147_483_648, 2_147_483_647])).toEqual([-2_147_483_648, 2_147_483_647]);
    expect(adjust([])).toBe(null);
    expect(adjust(Array(9).fill(1))).toBe(null);
    expect(ends(['oval', 'arrow'])).toEqual(['oval', 'arrow']);
    expect(fit('grow')).toBe('grow');
    expect(fit([1_000, 0])).toEqual([1_000, 0]);
    expect(fit([999, 0])).toBe(null);
    expect(transition({ type: 'push', ms: 100 })).toEqual({ type: 'push', ms: 100 });
    expect(transition({ type: 'push', ms: 99 })).toBe(null);
    expect(spanTo(['r1', 'c1'])).toEqual(['r1', 'c1']);
    expect(slideSize([914_400, 914_399])).toBe(null);
    expect(imageEntry([BLOB, 1, 16_384])).toEqual([BLOB, 1, 16_384]);
    expect(imageEntry([BLOB.toUpperCase(), 1, 1])).toBe(null);
    expect(imageEntry(['https://x/a.png', 1, 1])).toBe(null);
  });

  test('a theme has all twelve colours and two real fonts', () => {
    const names = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
    const colors = Object.fromEntries(names.map((n) => [n, '#AABBCC']));
    expect(colorScheme(colors)?.folHlink).toBe('#AABBCC');
    expect(colorScheme({ ...colors, dk1: 'tx1' })).toBe(null);
    expect(colorScheme({ dk1: '#000000' })).toBe(null);
    expect(colorMap({ bg1: 'dk1', tx1: 'lt1' })).toEqual({ bg1: 'dk1', tx1: 'lt1' });
    expect(colorMap({ bg1: 'bg2' })).toBe(null);
    expect(fonts({ major: 'A', minor: 'B' })).toEqual({ major: 'A', minor: 'B' });
    expect(fonts({ major: '+minor', minor: 'B' })).toBe(null);
  });

  test('a theme, a map and a transition take no key of their own', () => {
    const names = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
    expect(colorScheme(Object.fromEntries([...names, 'later'].map((n) => [n, '#AABBCC'])))).toBe(null);
    expect(colorMap({ bg1: 'dk1', later: 'lt1' })).toBe(null);
    expect(fonts({ major: 'A', minor: 'B', later: 'C' })).toBe(null);
    expect(transition({ type: 'push', later: 1 })).toBe(null);
  });

  test('nothing throws on a hostile value', () => {
    const rules = [adjust, color, colorMap, colorScheme, crop, ends, fill, fit, fonts, frame, imageEntry, levels, line, link, placeholder, slideSize, spanTo, transition];
    for (const rule of rules) {
      for (const value of HOSTILE) expect(() => rule(value)).not.toThrow();
    }
  });
});
