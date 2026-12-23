import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type { Stroke, TableBox, TableCell } from '../../deck';
import { Stage } from '../Stage';
import { tableEdges } from '../tableEdges';
import { color, emu, page, paragraph } from './slideFixtures';

const none: Stroke = { type: 'none' };
const solid = (hex: string, px = 1): Stroke => ({ type: 'solid', color: color(hex), width: emu(px), dash: 'solid' });

const cell = (row: number, col: number, over: Partial<TableCell> = {}): TableCell => ({
  row,
  col,
  rowSpan: 1,
  colSpan: 1,
  fill: { type: 'none' },
  vAlign: 'top',
  inset: [0, 0, 0, 0],
  borders: { top: none, right: none, bottom: none, left: none },
  bodies: [{ key: `${row}.${col}`, paragraphs: [paragraph(`r${row}c${col}`)] }],
  ...over,
});

const table = (cells: TableCell[], over: Partial<TableBox> = {}): TableBox => ({
  id: 't',
  from: 'slide',
  frame: [0, 0, emu(300), emu(80)],
  rot: 0,
  flipH: false,
  flipV: false,
  group: null,
  placeholder: null,
  name: 'Budget',
  alt: null,
  kind: 'table',
  fill: { type: 'solid', color: color('#eeeeee') },
  headerRow: true,
  rows: [
    { id: 'r1', size: emu(30) },
    { id: 'r2', size: emu(50) },
  ],
  cols: [
    { id: 'c1', size: emu(100) },
    { id: 'c2', size: emu(200) },
  ],
  cells,
  ...over,
});

const draw = (element: TableBox) => render(<Stage page={page([element])} scale={1} imageUrl={() => 'loading'} />);
const cellsOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[role="cell"], [role="columnheader"]')];

describe('table', () => {
  it('is a table with its header row marked', () => {
    draw(table([cell(0, 0), cell(0, 1), cell(1, 0), cell(1, 1)]));
    const grid = screen.getByRole('table', { name: 'Budget, table' });
    expect(screen.getAllByRole('row').length).toBe(2);
    expect(screen.getAllByRole('columnheader').map((one) => one.textContent)).toEqual(['r0c0', 'r0c1']);
    expect(screen.getAllByRole('cell').map((one) => one.textContent)).toEqual(['r1c0', 'r1c1']);
    expect(grid.style.gridTemplateColumns).toBe('100px 200px');
    expect(grid.style.gridTemplateRows).toBe('minmax(30px, auto) minmax(50px, auto)');
  });

  it('reads the cells of a row from left to right, however they are listed', () => {
    const { container } = draw(table([cell(1, 1), cell(0, 1), cell(1, 0), cell(0, 0)]));
    expect(cellsOf(container).map((one) => one.textContent)).toEqual(['r0c0', 'r0c1', 'r1c0', 'r1c1']);
  });

  it('places spans, the cells left of them keeping their column', () => {
    const { container } = draw(table([cell(0, 0, { rowSpan: 2 }), cell(0, 1), cell(1, 1)], { headerRow: false }));
    const [first, , last] = cellsOf(container);
    expect([first.style.gridRow, first.style.gridColumn]).toEqual(['1 / span 2', '1 / span 1']);
    expect([last.style.gridRow, last.style.gridColumn]).toEqual(['2 / span 1', '2 / span 1']);
    expect(last.getAttribute('aria-colindex')).toBe('2');
    expect(screen.queryAllByRole('columnheader').length).toBe(0);
  });

  it('draws a cell fill over the table fill, insets, alignment and several bodies', () => {
    const merged = cell(0, 0, {
      colSpan: 2,
      fill: { type: 'gradient', angle: 0, stops: [[0, color('#000000')], [100_000, color('#ffffff', 50_000)]] },
      vAlign: 'bottom',
      inset: [emu(4), emu(2), emu(4), emu(2)],
      bodies: [
        { key: 'a', paragraphs: [paragraph('upper')] },
        { key: null, paragraphs: [paragraph('lower')] },
      ],
    });
    const { container } = draw(table([merged, cell(1, 0, { fill: { type: 'solid', color: color('#ff0000', 50_000) } })]));
    const grid = screen.getByRole('table');
    expect(grid.querySelector<HTMLElement>(':scope > [data-fill]')!.style.backgroundColor).toBe('#eeeeee');
    const [top, below] = cellsOf(container);
    expect(top.textContent).toBe('upperlower');
    expect(top.querySelector<HTMLElement>('[data-fill]')!.style.backgroundImage).toBe(
      'linear-gradient(90deg, #000000 0%, rgba(255, 255, 255, 0.5) 100%)',
    );
    const column = top.querySelector<HTMLElement>('[data-text-body]')!;
    expect(column.style.justifyContent).toBe('flex-end');
    expect(column.style.padding).toBe('2px 4px');
    expect(below.querySelector<HTMLElement>('[data-fill]')!.style.backgroundColor).toBe('rgba(255, 0, 0, 0.5)');
  });
});

describe('tableEdges', () => {
  const borders = (over: Partial<TableCell['borders']>) => ({ borders: { top: none, right: none, bottom: none, left: none, ...over } });
  const named = (cells: TableCell[]) =>
    tableEdges(cells)
      .map((edge) => `${edge.across ? 'h' : 'v'}${edge.line}.${edge.at} ${edge.stroke.color.hex}`)
      .sort();

  it('draws a border between two cells once, the later cell winning when it has one', () => {
    const beside = (left: Stroke) => [
      cell(0, 0, borders({ right: solid('#111111') })),
      cell(0, 1, borders({ left })),
    ];
    expect(named(beside(solid('#222222')))).toEqual(['v1.0 #222222']);
    expect(named(beside(none))).toEqual(['v1.0 #111111']);
    const above = [cell(1, 0, borders({ top: solid('#444444') })), cell(0, 0, borders({ bottom: solid('#333333') }))];
    expect(named(above)).toEqual(['h1.0 #444444']);
  });

  it('runs a border along every line a span covers', () => {
    const tall = cell(0, 0, { rowSpan: 2, colSpan: 2, ...borders({ left: solid('#111111'), bottom: solid('#222222') }) });
    expect(named([tall])).toEqual(['h2.0 #222222', 'h2.1 #222222', 'v0.0 #111111', 'v0.1 #111111']);
  });

  it('lies on its grid line', () => {
    const { container } = draw(table([cell(1, 1, borders({ top: solid('#123456', 4), bottom: solid('#654321', 0) }))]));
    const [top, bottom] = [...container.querySelectorAll<HTMLElement>('[data-edge]')].sort((a) =>
      a.style.borderTop.includes('#123456') ? -1 : 1,
    );
    expect([top.style.gridRow, top.style.gridColumn, top.style.alignSelf, top.style.transform]).toEqual(['2', '2', 'start', 'translateY(-50%)']);
    expect(top.style.borderTop).toBe('4px solid #123456');
    expect([bottom.style.gridRow, bottom.style.alignSelf, bottom.style.transform]).toEqual(['2', 'end', 'translateY(50%)']);
    expect(bottom.style.borderTop).toBe('1px solid #654321');
    expect(top.getAttribute('aria-hidden')).toBe('true');
  });
});
