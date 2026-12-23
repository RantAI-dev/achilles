import { describe, expect, it } from 'bun:test';
import { buildAxis } from '../axisGeometry';
import { cellName, columnName } from '../columnName';

const sized = (sizes: number[]) => buildAxis(sizes.length, (i) => sizes[i - 1]);

describe('columnName', () => {
  it('counts in letters', () => {
    expect([1, 26, 27, 52, 702, 703, 16384].map(columnName)).toEqual(['A', 'Z', 'AA', 'AZ', 'ZZ', 'AAA', 'XFD']);
    expect(cellName({ row: 4, col: 2 })).toBe('B4');
  });
});

describe('buildAxis', () => {
  const axis = sized([10, 0, 0, 20, 30, 0]);

  it('gives the offset of an index and the total', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((i) => axis.offsetOf(i))).toEqual([0, 10, 10, 10, 30, 60, 60]);
    expect(axis.total).toBe(60);
    expect(axis.sizeOf(4)).toBe(20);
    expect(axis.sizeOf(2)).toBe(0);
  });

  it('finds the visible index at an offset, past hidden runs', () => {
    expect([0, 9.5, 10, 29, 30, 59].map((o) => axis.indexAt(o))).toEqual([1, 1, 4, 4, 5, 5]);
  });

  it('keeps an offset outside the axis on the first and last visible index', () => {
    expect(axis.indexAt(-5)).toBe(1);
    expect(axis.indexAt(60)).toBe(5);
    expect(axis.indexAt(1e9)).toBe(5);
  });

  it('steps over hidden runs and stays at the ends', () => {
    expect(axis.next(1)).toBe(4);
    expect(axis.prev(4)).toBe(1);
    expect(axis.next(5)).toBe(5);
    expect(axis.prev(1)).toBe(1);
    expect(axis.first()).toBe(1);
    expect(axis.last()).toBe(5);
  });

  it('moves a hidden index to a visible one', () => {
    expect(axis.visible(2)).toBe(4);
    expect(axis.visible(6)).toBe(5);
    expect(axis.visible(4)).toBe(4);
    expect(axis.visible(99)).toBe(5);
  });

  it('answers for hidden ends', () => {
    const ends = sized([0, 5, 5, 0]);
    expect(ends.first()).toBe(2);
    expect(ends.last()).toBe(3);
    expect(ends.prev(2)).toBe(2);
    expect(ends.next(3)).toBe(3);
  });

  it('asks each size once while building and never during a lookup', () => {
    let asked = 0;
    const big = buildAxis(200_000, () => {
      asked += 1;
      return 24;
    });
    expect(asked).toBe(200_000);
    expect(big.total).toBe(200_000 * 24);
    expect(big.offsetOf(200_000)).toBe(199_999 * 24);
    expect(big.indexAt(199_999 * 24)).toBe(200_000);
    expect(big.next(5)).toBe(6);
    expect(asked).toBe(200_000);
  });
});
