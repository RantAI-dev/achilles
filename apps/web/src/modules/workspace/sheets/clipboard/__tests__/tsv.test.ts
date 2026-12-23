import { describe, expect, it } from 'bun:test';
import { MAX_CELLS, MAX_COLS, MAX_ROWS, MAX_TEXT } from '../limits';
import { readTsv, toTsv } from '../tsv';
import type { ClipTable } from '../types';

function table(rows: string[][]): ClipTable {
  const cells = new Map<string, { text: string }>();
  rows.forEach((row, r) => row.forEach((text, c) => { if (text !== '') cells.set(`${r + 1}:${c + 1}`, { text }); }));
  return { rows: rows.length, cols: Math.max(...rows.map((row) => row.length)), cells, merges: [] };
}

function grid(read: ClipTable): string[][] {
  return Array.from({ length: read.rows }, (_, r) =>
    Array.from({ length: read.cols }, (_, c) => read.cells.get(`${r + 1}:${c + 1}`)?.text ?? ''));
}

describe('toTsv', () => {
  it('joins cells with tabs and rows with line breaks', () => {
    expect(toTsv(table([['a', 'b'], ['c', '']]))).toBe('a\tb\nc\t');
  });

  it('quotes only what would be misread', () => {
    expect(toTsv(table([['5" pipe', 'x "y" z']]))).toBe('5" pipe\tx "y" z');
    expect(toTsv(table([['a\tb', 'c\nd', '"e"']]))).toBe('"a\tb"\t"c\nd"\t"""e"""');
  });

  it('writes nothing where the text would be longer than is read', () => {
    const long = 'x'.repeat(MAX_TEXT);
    expect(toTsv(table([Array.from({ length: 600 }, () => long)])).length).toBe(0);
    expect(toTsv({ rows: MAX_ROWS, cols: MAX_COLS, cells: new Map(), merges: [] }).length).toBe(0);
  });

  it('writes a line break inside a cell as LF', () => {
    expect(toTsv(table([['a\r\nb\rc']]))).toBe('"a\nb\nc"');
  });
});

describe('readTsv', () => {
  it('takes CRLF, CR and LF', () => {
    expect(grid(readTsv('a\r\nb\rc\nd'))).toEqual([['a'], ['b'], ['c'], ['d']]);
  });

  it('does not count one final line break as a row', () => {
    expect(grid(readTsv('a\tb\r\n'))).toEqual([['a', 'b']]);
    expect(grid(readTsv('a\n\n'))).toEqual([['a'], ['']]);
  });

  it('reads quotes only at the very start of a cell', () => {
    expect(grid(readTsv('5" pipe\t"a\tb"'))).toEqual([['5" pipe', 'a\tb']]);
    expect(grid(readTsv('"say ""hi"""\t"x\r\ny"'))).toEqual([['say "hi"', 'x\ny']]);
  });

  it('takes a quote that does not close a whole cell literally', () => {
    expect(grid(readTsv('"hello" she said\tx'))).toEqual([['"hello" she said', 'x']]);
    expect(grid(readTsv('"open\tb\nc'))).toEqual([['"open', 'b'], ['c', '']]);
  });

  it('pads short rows', () => {
    const read = readTsv('a\nb\tc');
    expect([read.rows, read.cols]).toEqual([2, 2]);
    expect([...read.cells.keys()]).toEqual(['1:1', '2:1', '2:2']);
  });

  it('reads many quotes that close nothing in one pass', () => {
    const read = readTsv(`"\t${'""\t'.repeat(200_000)}`);
    expect(read.cells.get('1:1')?.text).toBe('"');
  });

  it('stops at the limits and says so', () => {
    const rows = readTsv('a\n'.repeat(MAX_ROWS + 5));
    expect(rows.rows).toBe(MAX_ROWS);
    expect(rows.dropped).toEqual(['rows']);
    const cols = readTsv(`${'a\t'.repeat(MAX_COLS + 5)}\nz`);
    expect([cols.rows, cols.cols]).toEqual([2, MAX_COLS]);
    expect(cols.cells.get('2:1')?.text).toBe('z');
    expect(cols.dropped).toEqual(['columns']);
    const cells = readTsv(`${'a\t'.repeat(999)}a\n`.repeat(260));
    expect(cells.cells.size).toBe(MAX_CELLS);
    expect(cells.dropped).toEqual(['cells']);
    const long = readTsv(`${'x'.repeat(MAX_TEXT - 1)}\u{1F600}`);
    expect(long.cells.get('1:1')?.text).toBe('x'.repeat(MAX_TEXT - 1));
    expect(long.dropped).toEqual(['text']);
  });
});

describe('what toTsv writes reads back', () => {
  const pieces = ['', 'a', ' ', '"', '""', '\t', '\n', '5" pipe', 'é', '\u{1F600}', '=1', "'"];
  let seed = 7;
  const next = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };

  it('for generated tables', () => {
    for (let run = 0; run < 500; run += 1) {
      const cols = 1 + next(4);
      const rows = Array.from({ length: 1 + next(4) }, () =>
        Array.from({ length: cols }, () => Array.from({ length: next(4) }, () => pieces[next(pieces.length)]).join('')));
      const written = toTsv(table(rows));
      expect(grid(readTsv(written))).toEqual(rows);
    }
  });
});
