// A box that fits its text: written once, when the text closes, by the person who typed.
import { act, render } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type * as Y from 'yjs';
import type { ShapeBox } from '../../deck';
import { grown, SHRINKS, shrunk } from '../fit';
import { TextEditor } from '../TextEditor';
import { BOX, benchOf, bodyIn, deckOf, editorIn, elementsOf, fromOther, openDom, type } from './bench';

const PX = 9525;

/** happy-dom lays nothing out: the text is as high as `height` says. */
let height: (root: HTMLElement) => number = () => 0;
let real: PropertyDescriptor;
beforeAll(() => {
  openDom();
  real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!;
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return height(this); } });
});
// Every DOM test file has the same window.
afterAll(() => void Object.defineProperty(HTMLElement.prototype, 'offsetHeight', real));

const box = (more: Partial<ShapeBox> = {}, text: Partial<ShapeBox['text']> = {}) =>
  ({
    kind: 'text', geom: 'rect', adjust: null, frame: [0, 0, 200 * PX, 100 * PX], rot: 0, flipH: false, flipV: false, ...more,
    text: { vAlign: 'top', inset: [0, 10 * PX, 0, 10 * PX], fit: 'grow', ...text },
  }) as ShapeBox;
const inPx = (frame: readonly number[] | null) => frame?.map((value) => Math.round(value / PX) + 0);

describe('the height of a box that grows', () => {
  test.each([
    ['top', 0], ['middle', -25], ['bottom', -50],
  ] as const)('text at the %s keeps its side', (vAlign, y) => {
    expect(inPx(grown(box({}, { vAlign }), 130))).toEqual([0, y, 200, 150]);
  });

  test('it also shrinks, and a small difference is none', () => {
    expect(inPx(grown(box(), 30))).toEqual([0, 0, 200, 50]);
    expect([grown(box(), 82), grown(box(), 78)]).toEqual([null, null]);
  });

  test('a turned or mirrored box keeps the side that the text is seen on', () => {
    // Turned right by a quarter the top is on the right: the box grows to the left.
    expect(inPx(grown(box({ rot: 5_400_000 }), 130))).toEqual([-25, -25, 200, 150]);
    expect(inPx(grown(box({ flipV: true }), 130))).toEqual([0, -50, 200, 150]);
  });

  test('a shape whose room is a part of it grows by more than the text', () => {
    const [, , , h] = inPx(grown(box({ geom: 'ellipse' }), 130))!;
    expect(h).toBeGreaterThan(200);
  });
});

describe('the shrink of a text', () => {
  const at = (needed: number) => (shrink: readonly [number, number]) => (needed * shrink[0]) / 100_000;
  test('is the first step that fits', () => {
    expect(shrunk(box({}, { fit: [100_000, 0] }), at(100))).toEqual([77_500, 20_000]);
    expect(shrunk(box({}, { fit: [55_000, 20_000] }), at(10))).toEqual([100_000, 0]);
    expect(shrunk(box({}, { fit: [100_000, 0] }), at(9_000))).toEqual(SHRINKS[SHRINKS.length - 1]);
  });
  test('stays when it is as good', () => {
    expect(shrunk(box({}, { fit: [78_000, 20_000] }), at(100))).toBe(null);
    expect(shrunk(box({}, { fit: 'none' }), at(100))).toBe(null);
  });
});

describe('on closing', () => {
  const shown = (fit: unknown, change: 'typed' | 'other' | 'none') => {
    const bench = benchOf(deckOf([{ content: ['ab'] }], { fit, frame: [0, 0, 200 * PX, 100 * PX], inset: [0, 0, 0, 0] }));
    const { container, unmount } = render(<TextEditor model={bench.model} place={BOX} scale={1} editable at="end" />);
    if (change === 'typed') act(() => type(editorIn(container), 'c'));
    if (change === 'other') act(() => fromOther(bench.doc, (doc) => bodyIn(doc).insert(0, [(bodyIn(doc).get(0) as Y.XmlElement).clone()])));
    return { bench, unmount };
  };

  test('the person who typed writes the height once, as a step of its own', () => {
    height = () => 150;
    const { bench, unmount } = shown('grow', 'typed');
    expect(bench.calls).toEqual([]);
    unmount();
    expect(bench.calls).toEqual([['place', 's', [['a', { frame: [0, 0, 200 * PX, 150 * PX], rot: 0, flip: null }]]]]);
    bench.model.history.undo();
    expect((elementsOf(bench.doc).get('a')!.get('frame') as number[])[3]).toBe(100 * PX);
    expect(bodyIn(bench.doc).toString()).toContain('abc');
  });

  test('the shrink is measured with the look of each step', () => {
    height = (root) => (Number.parseFloat(root.querySelector<HTMLElement>('[data-paragraph]')?.style.fontSize ?? '0') / 24) * 140;
    const { bench, unmount } = shown([100_000, 0], 'typed');
    unmount();
    expect(bench.calls).toEqual([['format', 's', ['a'], { fit: [70_000, 20_000] }]]);
  });

  test.each([
    ['somebody else changed the text', 'grow', 'other'], ['somebody else changed the text', [100_000, 0], 'other'],
    ['nobody did', 'grow', 'none'], ['nobody did', [100_000, 0], 'none'], ['the box does not fit its text', 'none', 'typed'],
  ] as const)('nothing is written when %s (%p)', (_name, fit, change) => {
    height = () => 150;
    const { bench, unmount } = shown(fit, change);
    unmount();
    expect(bench.calls).toEqual([]);
  });
});
