import { describe, expect, it } from 'bun:test';
import type { SlideElement, TableBox } from '../../deck';
import { color, emu, image, line, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { hitTest } from '../hitTest';
import type { Point } from '../geometry';

// The fixtures stand at (10, 20) and are 200 by 100 pixels.
const at = (x: number, y: number): Point => [emu(x), emu(y)];
const none = { type: 'none' as const };
const hits = (element: SlideElement, x: number, y: number) => hitTest([element], at(x, y), emu(2)) !== null;

const table: TableBox = {
  id: 't', from: 'slide', frame: [emu(10), emu(20), emu(200), emu(100)], rot: 0, flipH: false, flipV: false,
  group: null, placeholder: null, name: null, alt: null,
  kind: 'table', fill: none, headerRow: false, rows: [], cols: [], cells: [],
};

describe('hitTest', () => {
  it('takes a filled text box, a picture and a table anywhere in their box', () => {
    for (const element of [shape('a', { kind: 'text' }), image('a', { geom: 'ellipse' }), table]) {
      expect([hits(element, 11, 21), hits(element, 209, 119), hits(element, 9, 70), hits(element, 215, 70)]).toEqual([true, true, true, false]);
    }
  });

  it('takes a filled shape inside its outline, not in the corners it leaves', () => {
    const ellipse = shape('a', { geom: 'ellipse' });
    expect([hits(ellipse, 110, 70), hits(ellipse, 15, 25), hits(ellipse, 11, 70)]).toEqual([true, false, true]);
    const donut = shape('a', { geom: 'donut' });
    expect([hits(donut, 110, 70), hits(donut, 20, 70)]).toEqual([false, true]);
  });

  it('takes a shape or a text box without fill by its outline', () => {
    for (const kind of ['shape', 'text'] as const) {
      const bare = shape('a', { kind, fill: none });
      expect([hits(bare, 110, 70), hits(bare, 11, 70), hits(bare, 110, 121)]).toEqual([false, true, true]);
    }
  });

  it('takes a box without fill by its words too', () => {
    const words = textBox('Plan', { inset: [emu(20), emu(20), emu(20), emu(20)] });
    const bare = shape('a', { fill: none, text: words });
    expect([hits(bare, 110, 70), hits(bare, 20, 70)]).toEqual([true, true]);
    // An empty placeholder shows its prompt where its words go.
    expect(hits(shape('a', { fill: none, placeholder: 'title' }), 110, 70)).toBe(true);
  });

  it('takes a line by the distance to it, mirrored as it is drawn', () => {
    const down = line('a');
    expect([hits(down, 110, 70), hits(down, 110, 72), hits(down, 110, 80), hits(down, 30, 110)]).toEqual([true, true, false, false]);
    const up = line('a', { flipV: true });
    expect([hits(up, 30, 110), hits(up, 30, 30)]).toEqual([true, false]);
    const bent = line('a', { geom: 'bentConnector2' });
    expect([hits(bent, 110, 20), hits(bent, 210, 70), hits(bent, 110, 70)]).toEqual([true, true, false]);
    const wide = line('a', { stroke: { type: 'solid', color: color('#000000'), width: emu(20), dash: 'solid' } });
    expect(hits(wide, 110, 80)).toBe(true);
  });

  it('follows the turn of a box', () => {
    // A quarter turn stands the box on end about (110, 70).
    const turned = shape('a', { rot: 90 * 60_000 });
    expect([hits(turned, 110, -25), hits(turned, 20, 70)]).toEqual([true, false]);
    const flipped = shape('a', { geom: 'rtTriangle', flipH: true });
    expect([hits(flipped, 200, 40), hits(flipped, 30, 40)]).toEqual([true, false]);
  });

  it('answers with the topmost box of the page itself', () => {
    const elements = [shape('under'), shape('over'), shape('layout', { from: 'layout' })];
    expect(hitTest(elements, at(100, 70), 0)).toEqual({ id: 'over', ids: ['over'] });
    expect(hitTest(elements, at(100, 70), 0, 'layout')).toEqual({ id: 'layout', ids: ['layout'] });
    expect(hitTest(elements, at(500, 70), 0) === null).toBe(true);
  });

  it('answers with the whole group of the box', () => {
    const elements = [shape('a', { group: 'g' }), shape('b', { group: 'g', frame: [emu(400), 0, emu(10), emu(10)] }), shape('c', { frame: [emu(600), 0, 1, 1] })];
    expect(hitTest(elements, at(100, 70), 0)).toEqual({ id: 'a', ids: ['a', 'b'] });
  });
});
