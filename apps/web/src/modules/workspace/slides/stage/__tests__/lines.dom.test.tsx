import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type { LineBox, LineEnd } from '../../deck';
import { lineShape } from '../lines';
import { Stage } from '../Stage';
import { color, emu, line, page } from './slideFixtures';

const d = (geom: string, adjust: number[] | null = null) => lineShape(geom, 200, 100, adjust, ['none', 'none'], 2).full;

describe('connector paths', () => {
  it('run from corner to corner of the frame', () => {
    expect(d('straight')).toBe('M 0 0 L 200 100');
    expect(d('bentConnector2')).toBe('M 0 0 L 200 0 L 200 100');
    expect(d('bentConnector3')).toBe('M 0 0 L 100 0 L 100 100 L 200 100');
    expect(d('bentConnector3', [25_000])).toBe('M 0 0 L 50 0 L 50 100 L 200 100');
    expect(d('bentConnector4')).toBe('M 0 0 L 100 0 L 100 50 L 200 50 L 200 100');
    expect(d('bentConnector5', [10_000, 20_000, 90_000])).toBe('M 0 0 L 20 0 L 20 20 L 180 20 L 180 100 L 200 100');
    expect(d('somethingElse')).toBe('M 0 0 L 200 100');
  });

  it('round the corners of the curved ones', () => {
    expect(d('curvedConnector2')).toBe('M 0 0 C 100 0 200 50 200 100');
    expect(d('curvedConnector3')).toBe('M 0 0 C 50 0 100 25 100 50 C 100 75 150 100 200 100');
    expect(d('curvedConnector4')).toBe('M 0 0 C 50 0 100 12.5 100 25 C 100 37.5 125 50 150 50 C 175 50 200 75 200 100');
    expect(d('curvedConnector5').split('C').length).toBe(5);
  });
});

describe('line ends', () => {
  // A 4 px line along x, so each end is 3 widths, 12 px, long and wide.
  const at = (start: LineEnd, end: LineEnd) => lineShape('straight', 100, 0, null, [start, end], 4);

  it('draws each of the six kinds, pointing outwards, sized by the width', () => {
    expect(at('none', 'none').heads).toEqual([]);
    expect(at('none', 'triangle').heads).toEqual([{ d: 'M 100 0 L 88 6 L 88 -6 Z', open: false }]);
    expect(at('triangle', 'none').heads).toEqual([{ d: 'M 0 0 L 12 -6 L 12 6 Z', open: false }]);
    expect(at('none', 'stealth').heads[0].d).toBe('M 100 0 L 88 6 L 92.8 0 L 88 -6 Z');
    expect(at('none', 'diamond').heads[0].d).toBe('M 106 0 L 100 6 L 94 0 L 100 -6 Z');
    expect(at('none', 'oval').heads[0].d).toBe('M 106 0 A 6 6 0 0 1 94 0 A 6 6 0 0 1 106 0 Z');
    expect(at('none', 'arrow').heads).toEqual([{ d: 'M 88 6 L 100 0 L 88 -6', open: true }]);
  });

  it('keeps ends of a hairline big enough to see', () => {
    expect(lineShape('straight', 100, 0, null, ['none', 'triangle'], 0).heads[0].d).toBe('M 100 0 L 92 4 L 92 -4 Z');
  });

  it('stops the stroke short of a solid point and keeps the whole path for the pointer', () => {
    const both = at('triangle', 'stealth');
    expect(both.stroke).toBe('M 7.2 0 L 94 0');
    expect(both.full).toBe('M 0 0 L 100 0');
  });

  it('points along the last piece of a bent or curved line', () => {
    expect(lineShape('bentConnector2', 100, 50, null, ['none', 'triangle'], 4).heads[0].d).toBe('M 100 50 L 94 38 L 106 38 Z');
    expect(lineShape('curvedConnector2', 100, 50, null, ['triangle', 'none'], 4).heads[0].d).toBe('M 0 0 L 12 -6 L 12 6 Z');
  });

  it('stays finite for a line of no length', () => {
    const none = lineShape('curvedConnector3', 0, 0, null, ['arrow', 'triangle'], 2);
    for (const path of [none.full, none.stroke, ...none.heads.map((head) => head.d)]) {
      expect(/NaN|Infinity/.test(path)).toBe(false);
    }
  });
});

describe('a line on the stage', () => {
  const draw = (over: Partial<LineBox>) => {
    const { container } = render(<Stage page={page([line('l', over)])} scale={1} imageUrl={() => 'loading'} />);
    return [...container.querySelectorAll<SVGPathElement>('[data-box="l"] path')];
  };

  it('draws the dashes, the ends and a wide path for the pointer', () => {
    const [stroke, head, hit] = draw({
      stroke: { type: 'solid', color: color('#cc0000', 50_000), width: emu(4), dash: 'longDash' },
      ends: ['none', 'triangle'],
    });
    expect(stroke.getAttribute('stroke-dasharray')).toBe('32 12');
    expect(stroke.getAttribute('fill')).toBe('none');
    expect(head.getAttribute('fill')).toBe('#cc0000');
    expect(head.getAttribute('fill-opacity')).toBe('0.5');
    expect(hit.getAttribute('stroke')).toBe('transparent');
    expect(Number(hit.getAttribute('stroke-width')) >= 16).toBe(true);
    expect(hit.style.pointerEvents).toBe('stroke');
  });

  it('draws width 0 as a hairline', () => {
    const [stroke] = draw({ stroke: { type: 'solid', color: color('#000000'), width: 0, dash: 'dot' } });
    expect(stroke.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    expect(stroke.getAttribute('stroke-dasharray')).toBe('1 3');
  });

  it('is named and can be pointed at when it has no stroke', () => {
    const paths = draw({ stroke: { type: 'none' }, ends: ['oval', 'oval'], name: 'Arrow 4' });
    screen.getByRole('img', { name: 'Arrow 4, line' });
    expect(paths.map((path) => path.getAttribute('stroke'))).toEqual(['transparent']);
  });
});
