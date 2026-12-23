import { describe, expect, it } from 'bun:test';
import { MAX_CELLS, MAX_COLS, MAX_FORMULA, MAX_MERGES, MAX_ROWS, MAX_TEXT } from '../limits';
import { readOwn, toOwn } from '../own';
import type { ClipTable } from '../types';

const full: ClipTable = {
  rows: 2, cols: 3, colSizes: [90, undefined, 110], merges: [{ top: 2, left: 1, bottom: 2, right: 2 }],
  source: { document: 'doc-1', sheet: 'sheet1', area: { top: 3, left: 2, bottom: 4, right: 4 }, cut: true, copyId: 'copy-1' },
  cells: new Map([
    ['1:1', { stored: 2, value: 2, text: '2' }],
    ['1:2', { stored: '=`r1,c1`*2', formula: '=A1*2', value: 4, text: '4', style: { bold: true, border: { top: { style: 'thin', color: '#FF0000' } } } }],
    ['1:3', { stored: { f: '=1', to: 'r1:c3' }, formula: '=1', value: true, text: 'TRUE' }],
    ['2:1', { text: '', style: { numFmt: '0%', font: 'Arial', size: 10, fill: '#00FF00', align: 'center', vAlign: 'middle' } }],
  ]),
};

const written = () => JSON.parse(toOwn(full));
/** The written form with one thing about it changed. */
const changed = (change: (json: ReturnType<typeof written>) => void) => {
  const json = written();
  change(json);
  return readOwn(JSON.stringify(json));
};

describe('own format', () => {
  it('keeps the stored cells and the source', () => {
    expect(readOwn(toOwn(full))).toEqual(full);
    const bare: ClipTable = { rows: 1, cols: 1, cells: new Map(), merges: [] };
    expect(readOwn(toOwn(bare))).toEqual(bare);
  });

  it('gives null for what is not this format', () => {
    for (const text of ['', 'x', 'null', '[]', '{}', '1', '"a"', '{"version":1}', `${'['.repeat(100_000)}`]) {
      expect(readOwn(text)).toBeNull();
    }
    expect(changed((j) => { j.version = 2; })).toBeNull();
  });

  it('checks every field and every limit', () => {
    const wrong: ((j: ReturnType<typeof written>) => void)[] = [
      (j) => { j.rows = 0; }, (j) => { j.rows = 1.5; }, (j) => { j.rows = MAX_ROWS + 1; }, (j) => { j.cols = MAX_COLS + 1; },
      (j) => { j.cols = '3'; }, (j) => { j.cells = {}; }, (j) => { j.cells[0] = ['1:1']; }, (j) => { j.cells[0][0] = '3:1'; },
      (j) => { j.cells[0][0] = '1:4'; }, (j) => { j.cells[0][0] = '01:1'; }, (j) => { j.cells[0][0] = '__proto__'; },
      (j) => { j.cells[1][0] = '1:1'; }, (j) => { delete j.cells[0][1].text; }, (j) => { j.cells[0][1].text = 'x'.repeat(MAX_TEXT + 1); },
      (j) => { j.cells[0][1].stored = null; }, (j) => { j.cells[0][1].stored = ''; },
      (j) => { j.cells[2][1].stored = { f: 1, to: 'r1:c3' }; }, (j) => { j.cells[2][1].stored = { f: '=1', to: 'x' }; },
      (j) => { j.cells[2][1].stored = { f: '=1', to: 'r1:c3', more: 1 }; },
      (j) => { j.cells[1][1].formula = 1; }, (j) => { j.cells[0][1].value = {}; },
      (j) => { j.cells[1][1].style = []; }, (j) => { j.cells[1][1].style.bold = false; }, (j) => { j.cells[1][1].style.color = 'red'; },
      (j) => { j.cells[1][1].style.size = 500; }, (j) => { j.cells[1][1].style.align = 'top'; },
      (j) => { j.cells[1][1].style.font = ''; }, (j) => { j.cells[1][1].style.numFmt = 'x'.repeat(256); },
      (j) => { j.cells[1][1].style.border.top.style = 'solid'; }, (j) => { j.cells[1][1].style.border.top.color = '#FFF'; },
      (j) => { j.merges = [{ top: 1, left: 1, bottom: 1, right: 1 }]; }, (j) => { j.merges = [{ top: 1, left: 1, bottom: 3, right: 1 }]; },
      (j) => { j.merges = [{ top: 2, left: 1, bottom: 1, right: 1 }]; }, (j) => { j.merges.push({ top: 1, left: 2, bottom: 2, right: 3 }); },
      (j) => { j.merges = Array(MAX_MERGES + 1).fill(j.merges[0]); }, (j) => { j.cells = Array(MAX_CELLS + 1).fill(j.cells[0]); },
      (j) => { j.colSizes = [0]; }, (j) => { j.colSizes = [2_501]; }, (j) => { j.colSizes = [1, 1, 1, 1]; },
      (j) => { j.source = null; }, (j) => { j.source.document = ''; }, (j) => { j.source.sheet = 'a b'; },
      (j) => { j.source.area.bottom = 2; }, (j) => { j.source.area.top = 0; }, (j) => { j.source.cut = 'yes'; },
      (j) => { delete j.source.copyId; },
    ];
    for (const [index, change] of wrong.entries()) expect([index, changed(change)]).toEqual([index, null]);
  });

  it('counts the apostrophe of an escaped text on top of the text', () => {
    const escaped = `'${'x'.repeat(MAX_TEXT)}`;
    expect(changed((j) => { j.cells[0][1].stored = escaped; })?.cells.get('1:1')?.stored).toBe(escaped);
    expect(changed((j) => { j.cells[0][1].stored = 'x'.repeat(MAX_TEXT + 1); })).toBeNull();
  });

  it('drops a formula it refuses and keeps the rest of the paste', () => {
    const tooLong = `=${'1'.repeat(MAX_FORMULA)}`;
    const cases: [string, (j: ReturnType<typeof written>) => void][] = [
      ['1:2', (j) => { j.cells[1][1].stored = tooLong; }],
      ['1:2', (j) => { j.cells[1][1].formula = 'A1'; }],
      ['1:2', (j) => { j.cells[1][1].r1c1 = tooLong; }],
      ['1:3', (j) => { j.cells[2][1].stored = { f: '1', to: 'r1:c3' }; }],
    ];
    for (const [key, change] of cases) {
      const read = changed(change);
      const { value, text, style } = full.cells.get(key) ?? { text: '' };
      expect(read?.cells.get(key)).toEqual({ value, text, ...(style ? { style } : {}) });
      expect([read?.cells.size, read?.dropped]).toEqual([4, ['formulas']]);
    }
  });

  it('takes an empty string as no value', () => {
    expect(changed((j) => { j.cells[0][1].value = ''; })?.cells.get('1:1')).toEqual({ stored: 2, text: '2' });
  });

  it('takes nothing from __proto__ and other keys it does not know', () => {
    const text = toOwn(full).replace('{', '{"__proto__":{"polluted":1},"extra":1,');
    const read = readOwn(text.replace('"text":"2"', '"text":"2","__proto__":{"formula":"=1"},"constructor":{}'));
    expect(read).toEqual(full);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });
});
