import { describe, expect, it } from 'bun:test';
import { OVERFLOW_REACH } from '../paint';
import type { Area } from '../types';
import { draw, num, text, theme, type Call } from './paintScene';
import { counted, farMerges } from './sheetModel';

/** Grid lines: one device pixel thick rects in the grid line colour, inside the cells. */
const gridLines = (rects: number[][]) => ({
  vertical: rects.filter(([, , w, h]) => w === 1 && h > 1),
  horizontal: rects.filter(([, , w, h]) => h === 1 && w > 1),
});

describe('what is read', () => {
  const count = (frozen: number) => {
    let reads = 0;
    const seen = new Set<string>();
    draw(
      {
        rows: 200_000,
        cols: 16_384,
        frozenRows: frozen,
        frozenCols: frozen,
        cell: (row, col) => {
          reads += 1;
          seen.add(`${row},${col}`);
          return col % 3 === 0 ? text('a long text that wants more room than it has') : null;
        },
      },
      { scrollX: 100_000, scrollY: 1_000_000 },
    );
    return { reads, distinct: seen.size };
  };

  it('is the window and a bounded reach beside it, each cell once', () => {
    for (const frozen of [0, 2]) {
      const { reads, distinct } = count(frozen);
      expect(reads).toBe(distinct);
      // 11 rows of at most 8 columns are in view.
      expect(reads).toBeLessThanOrEqual(13 * (8 + 2 * OVERFLOW_REACH));
    }
  });

  it('stays bounded on an empty sheet', () => {
    let reads = 0;
    draw({ cols: 16_384, cell: () => ((reads += 1), null) }, { scrollX: 100_000 });
    expect(reads).toBeLessThanOrEqual(11 * (7 + 2 * OVERFLOW_REACH));
  });
});

describe('order', () => {
  it('draws fills, grid lines, text, borders, peers, then the selection', () => {
    const { calls } = draw(
      { cells: { '2,2': text('hi', { fill: '#FFF2CC', border: { bottom: { style: 'thick', color: '#FF0000' } } }) } },
      { peers: [{ id: 'p', name: 'Ana', tone: 1, active: { row: 3, col: 3 }, area: { top: 3, left: 3, bottom: 3, right: 3 } }] },
    );
    const at = (test: (c: Call) => boolean) => calls.findIndex(test);
    const order = [
      at((c) => c.name === 'fillRect' && c.fillStyle === '#FFF2CC'),
      at((c) => c.name === 'fillRect' && c.fillStyle === theme.gridLine),
      at((c) => c.name === 'fillText' && c.args[0] === 'hi'),
      at((c) => c.name === 'fillRect' && c.fillStyle === '#FF0000'),
      at((c) => c.name === 'fillRect' && c.fillStyle === theme.peers[1]),
      at((c) => c.name === 'fillRect' && c.fillStyle === theme.accent),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe('merges', () => {
  const merges = [{ top: 2, left: 2, bottom: 3, right: 3 }];

  it('draw no grid line inside', () => {
    const { rects, view } = draw({ merges });
    const h = view.headerWidth;
    const { vertical } = gridLines(rects(theme.gridLine));
    // The line between columns 2 and 3 is missing in rows 2 and 3 only.
    const between = vertical.filter(([x]) => x === h + 200 - 1).map(([, y]) => y);
    expect(between).toContain(24);
    expect(between).not.toContain(44);
    expect(between).not.toContain(64);
  });

  it('show their content when only part of them is in view', () => {
    const { texts } = draw({ merges: [{ top: 1, left: 1, bottom: 30, right: 2 }], cells: { '1,1': text('tall', { vAlign: 'bottom' }) } }, { scrollY: 500 });
    expect(texts()).toContain('tall');
  });
});

describe('text', () => {
  const x = (call: Call | undefined) => call?.args[1] as number;

  it('puts numbers right, text left, booleans and errors centred, unless aligned', () => {
    const { textCall, view } = draw({
      cells: {
        '1,1': text('ab'),
        '2,1': num('12'),
        '3,1': { text: 'TRUE', kind: 'bool', style: null },
        '4,1': { text: '#REF!', kind: 'error', style: null },
        '5,1': num('34', { align: 'left' }),
      },
    });
    const h = view.headerWidth;
    expect(x(textCall('ab'))).toBe(h + 4);
    expect(x(textCall('12'))).toBe(h + 100 - 4 - 14);
    expect(x(textCall('TRUE'))).toBe(h + 50 - 14);
    expect(x(textCall('#REF!'))).toBe(Math.round(h + 50 - 17.5));
    expect(x(textCall('34'))).toBe(h + 4);
  });

  it('sits at the bottom unless told otherwise', () => {
    const y = (vAlign?: 'top' | 'middle') =>
      draw({ rowSize: () => 60, cells: { '1,1': text('v', vAlign ? { vAlign } : null) } }).textCall('v')!.args[2] as number;
    expect(y('top')).toBeLessThan(y('middle'));
    expect(y('middle')).toBeLessThan(y());
  });

  it('writes the style into the font, with the size in points', () => {
    const { textCall } = draw({ cells: { '1,1': text('f', { bold: true, italic: true, size: 12, font: 'Calibri' }) } });
    expect(textCall('f')!.font).toBe('italic bold 16px "Calibri", Geist, sans-serif');
  });

  it('underlines and strikes through', () => {
    const { calls, textCall } = draw({ cells: { '1,1': text('us', { underline: true, strike: true }) } });
    const at = calls.indexOf(textCall('us')!);
    const lines = calls.slice(at + 1, at + 3);
    expect(lines.map((c) => [c.name, (c.args as number[])[2]])).toEqual([['fillRect', 14], ['fillRect', 14]]);
  });

  const long = 'a text that is much longer than one cell'; // 280 px

  it('overflows into empty cells and takes the grid lines away', () => {
    const { rects, view, calls } = draw({ cells: { '1,1': text(long) } });
    const h = view.headerWidth;
    const clip = calls.find((c) => c.name === 'rect' && (c.args as number[])[2] === 300);
    expect(clip).toBeTruthy();
    const firstRow = gridLines(rects(theme.gridLine)).vertical.filter(([, y]) => y === 24).map(([x0]) => x0);
    expect(firstRow).not.toContain(h + 99);
    expect(firstRow).not.toContain(h + 199);
    expect(firstRow).toContain(h + 299);
  });

  it('stops overflowing at a filled cell', () => {
    const { rects, view } = draw({ cells: { '1,1': text(long), '1,2': text('next') } });
    const firstRow = gridLines(rects(theme.gridLine)).vertical.filter(([, y]) => y === 24).map(([x0]) => x0);
    expect(firstRow).toContain(view.headerWidth + 99);
  });

  it('overflows to the left when right aligned, and from outside the window', () => {
    const right = draw({ cells: { '1,4': text(long, { align: 'right' }) } });
    expect(x(right.textCall(long))).toBe(right.view.headerWidth + 400 - 4 - 280);
    expect(draw({ cells: { '1,1': text(long) } }, { scrollX: 150 }).texts()).toContain(long);
  });

  it('shows ##### for a number that does not fit and never overflows it', () => {
    const { texts } = draw({ colSize: () => 40, cells: { '1,1': num('123456789') } });
    expect(texts()).not.toContain('123456789');
    expect(texts()).toContain('####');
  });

  it('wraps into lines at words and at line breaks', () => {
    const { texts } = draw({ rowSize: () => 80, cells: { '1,1': text('first second third\nfourth', { wrap: true }) } });
    expect(texts()).toEqual(expect.arrayContaining(['first second', 'third', 'fourth']));
  });

  it('breaks a word that is wider than the cell', () => {
    const { texts } = draw({ rowSize: () => 80, cells: { '1,1': text('x'.repeat(20), { wrap: true }) } });
    expect(texts()).toEqual(expect.arrayContaining(['x'.repeat(13), 'x'.repeat(7)]));
  });

  it('shows one line without wrap', () => {
    expect(draw({ cells: { '1,1': text('a\nb') } }).texts()).toContain('a b');
  });

  it('dims a value that is being calculated', () => {
    const { textCall } = draw({ cells: { '1,1': { ...num('5'), pending: true }, '2,1': num('6') } });
    expect(textCall('5')!.alpha).toBeLessThan(1);
    expect(textCall('6')!.alpha).toBe(1);
  });
});

describe('borders', () => {
  const sides = (style: 'thin' | 'medium' | 'thick' | 'double' | 'dotted' | 'dashed') =>
    draw({ cells: { '2,2': text('', { border: { top: { style, color: '#FF0000' } } }) } }).calls.filter(
      (c) => c.fillStyle === '#FF0000' && c.name === 'fillRect',
    );

  it('have their widths', () => {
    expect((sides('thin')[0].args as number[])[3]).toBe(1);
    expect((sides('medium')[0].args as number[])[3]).toBe(2);
    expect((sides('thick')[0].args as number[])[3]).toBe(3);
    expect(sides('double')).toHaveLength(2);
  });

  it('are broken into dots and dashes', () => {
    for (const style of ['dotted', 'dashed'] as const) {
      const rects = sides(style);
      expect(rects.length).toBeGreaterThan(5);
      expect((rects[0].args as number[])[2]).toBe(style === 'dotted' ? 1 : 4);
    }
  });
});

describe('headers and frozen parts', () => {
  it('name the rows and columns and mark the selected range', () => {
    const { texts, rects } = draw({}, { selection: { active: { row: 2, col: 2 }, anchor: { row: 2, col: 2 }, area: { top: 2, left: 2, bottom: 3, right: 2 }, whole: null } });
    expect(texts()).toEqual(expect.arrayContaining(['A', 'B', 'C', '1', '2', '3']));
    expect(rects(theme.headerMarked)).toHaveLength(3);
  });

  it('reach AA and XFD', () => {
    expect(draw({ cols: 16_384 }, { scrollX: 2600 }).texts()).toContain('AA');
    expect(draw({ cols: 16_384 }, { scrollX: 16_384 * 100 - 400 }).texts()).toContain('XFD');
  });

  it('keeps frozen rows and columns and draws their edge', () => {
    const { texts, rects, view } = draw(
      { frozenRows: 1, frozenCols: 1, cells: { '1,1': text('corner'), '1,9': text('top'), '9,1': text('side') } },
      { scrollX: 700, scrollY: 140 },
    );
    expect(texts()).toEqual(expect.arrayContaining(['corner', 'top', 'side']));
    expect(rects(theme.frozenLine)).toEqual([
      [view.headerWidth + 100 - 1, 0, 1, 224],
      [0, 24 + 20 - 1, 500, 1],
    ]);
  });
});

describe('peers', () => {
  const at = (row: number) => ({ id: 'p', name: 'Ana', tone: 3, active: { row, col: 2 }, area: { top: row, left: 2, bottom: row, right: 2 } });

  it('get a frame, and a name tag while it is shown', () => {
    const framed = draw({}, { peers: [at(2)] });
    expect(framed.rects(theme.peers[1]).length).toBeGreaterThanOrEqual(4);
    expect(framed.texts()).not.toContain('Ana');
    expect(draw({}, { peers: [at(2)], tags: new Set(['p']) }).texts()).toContain('Ana');
  });

  it('draw nothing outside the view', () => {
    const { rects, texts } = draw({}, { peers: [at(90)], tags: new Set(['p']) });
    expect(rects(theme.peers[1])).toHaveLength(0);
    expect(texts()).not.toContain('Ana');
  });
});

describe('sharpness', () => {
  it('scales to the device and snaps lines to whole device pixels', () => {
    const dpr = 1.5;
    const { calls, rects } = draw({ colSize: () => 33.4 }, { dpr });
    expect(calls[0]).toMatchObject({ name: 'setTransform', args: [dpr, 0, 0, dpr, 0, 0] });
    for (const rect of rects(theme.gridLine)) {
      for (const value of rect) expect(Math.abs(value * dpr - Math.round(value * dpr))).toBeLessThan(1e-6);
    }
  });
});

describe('merges far from the view', () => {
  it('cost a frame nothing', () => {
    const near = { top: 3, left: 2, bottom: 4, right: 3 };
    const reads = (merges: Area[]) => {
      const sheet = counted(merges);
      const spec = { rows: 200_000, cols: 16_384, merges: sheet.merges, cells: { '3,2': text('merged') } };
      draw(spec);
      sheet.reset();
      draw(spec);
      return sheet.reads();
    };
    expect(reads([near, ...farMerges])).toBe(reads([near]));
  });
});
