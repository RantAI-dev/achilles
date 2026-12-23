import { describe, expect, it } from 'bun:test';
import { buildAxis } from '../axisGeometry';
import { hitTest } from '../hitTest';
import { offsetFor, SCROLL_CAP, scrollFor, spacerLength } from '../scrollMap';
import { areaRect, makeView, revealOffsets, shown } from '../viewport';

const view = (over: Partial<Parameters<typeof makeView>[0]> = {}) =>
  makeView({
    width: 500,
    height: 224,
    rows: buildAxis(1000, () => 20),
    cols: buildAxis(100, () => 100),
    frozenRows: 0,
    frozenCols: 0,
    scrollX: 0,
    scrollY: 0,
    ...over,
  });

describe('scroll mapping', () => {
  it('is one to one below the cap', () => {
    expect(spacerLength(5000, 200)).toBe(5000);
    expect(scrollFor(1234, 5000, 200)).toBe(1234);
    expect(offsetFor(1234, 5000, 200)).toBe(1234);
  });

  it('reaches the first and the last row above the cap', () => {
    const content = SCROLL_CAP * 4;
    expect(spacerLength(content, 200)).toBe(SCROLL_CAP);
    expect(offsetFor(0, content, 200)).toBe(0);
    expect(offsetFor(SCROLL_CAP - 200, content, 200)).toBe(content - 200);
    expect(scrollFor(content - 200, content, 200)).toBe(SCROLL_CAP - 200);
    expect(offsetFor(scrollFor(content / 2, content, 200), content, 200)).toBeCloseTo(content / 2, 3);
  });

  it('has nowhere to scroll when everything shows', () => {
    expect(offsetFor(50, 100, 200)).toBe(0);
    expect(scrollFor(50, 100, 200)).toBe(0);
  });
});

describe('view', () => {
  it('widens the row numbers for long sheets', () => {
    expect(view({ rows: buildAxis(200_000, () => 20) }).headerWidth).toBeGreaterThan(view().headerWidth);
  });

  it('lists the frozen indices and the scrolled window after them', () => {
    const frozen = view({ frozenRows: 2, scrollY: 100 });
    expect(shown(frozen, 'row')).toEqual({ frozen: [1, 2], scrolled: [8, 9, 10, 11, 12, 13, 14, 15] });
  });

  it('places an area under frozen parts', () => {
    const v = view({ frozenCols: 1, scrollX: 150 });
    const h = v.headerWidth;
    expect(areaRect(v, { top: 1, left: 1, bottom: 1, right: 1 })).toEqual({ x: h, y: 24, width: 100, height: 20 });
    expect(areaRect(v, { top: 1, left: 2, bottom: 1, right: 2 })).toBeNull();
    expect(areaRect(v, { top: 1, left: 3, bottom: 1, right: 3 })).toEqual({ x: h + 100, y: 24, width: 50, height: 20 });
    expect(areaRect(v, { top: 1, left: 1, bottom: 1, right: 2 })).toEqual({ x: h, y: 24, width: 100, height: 20 });
  });

  it('scrolls just far enough to reveal a cell', () => {
    const v = view({ frozenRows: 1 });
    expect(revealOffsets(v, { row: 1, col: 1 })).toEqual({ scrollX: 0, scrollY: 0 });
    // Rows 2.. lie under the frozen one; the window below it is 180 high.
    expect(revealOffsets(v, { row: 11, col: 1 }).scrollY).toBe(200 - 180);
    expect(revealOffsets(view({ frozenRows: 1, scrollY: 100 }), { row: 3, col: 1 }).scrollY).toBe(20);
  });
});

describe('hitTest', () => {
  const v = view();
  const h = v.headerWidth;

  it('tells the corner, the headers and the cells apart', () => {
    expect(hitTest(v, 5, 5)).toEqual({ target: 'corner' });
    expect(hitTest(v, h + 150, 10)).toEqual({ target: 'col', col: 2 });
    expect(hitTest(v, 5, 24 + 25)).toEqual({ target: 'row', row: 2 });
    expect(hitTest(v, h + 150, 24 + 45)).toEqual({ target: 'cell', row: 3, col: 2 });
  });

  it('finds a resize handle at least 8 px wide on a header edge', () => {
    for (const dx of [-4, 0, 4]) expect(hitTest(v, h + 100 + dx, 10)).toMatchObject({ target: 'col', resize: 1 });
    for (const dy of [-4, 4]) expect(hitTest(v, 5, 24 + 20 + dy)).toMatchObject({ target: 'row', resize: 1 });
    expect(hitTest(v, h + 100 + 6, 10)).toEqual({ target: 'col', col: 2 });
  });

  it('resizes the visible neighbour of a hidden column', () => {
    const hidden = view({ cols: buildAxis(100, (i) => (i === 2 ? 0 : 100)) });
    expect(hitTest(hidden, hidden.headerWidth + 101, 10)).toMatchObject({ resize: 1 });
  });
});
