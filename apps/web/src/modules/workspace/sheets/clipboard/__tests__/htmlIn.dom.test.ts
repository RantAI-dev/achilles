import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { toHtml } from '../htmlOut';
import { readHtml } from '../htmlIn';
import { MAX_COLS, MAX_TEXT } from '../limits';
import { formulaAt } from '../r1c1';
import type { ClipTable } from '../types';
import { EXCEL, GOOGLE_SHEETS, LIBREOFFICE, WEB_PAGE } from './fixtures/appTables';
import { attachDom, detachDom } from '../../../../../test/dom';

// Nothing is rendered, so the file does without the `.tsx` preload and its Testing Library.
attachDom();
afterAll(detachDom);

const read = (html: string): ClipTable => {
  const table = readHtml(html);
  if (!table) throw new Error('no table');
  return table;
};
const texts = (table: ClipTable) => Array.from({ length: table.rows }, (_, r) =>
  Array.from({ length: table.cols }, (_, c) => table.cells.get(`${r + 1}:${c + 1}`)?.text ?? ''));

describe('readHtml from Google Sheets', () => {
  const table = read(GOOGLE_SHEETS);

  it('reads values, formats, formulas and widths', () => {
    expect([table.rows, table.cols, table.colSizes]).toEqual([2, 2, [100, 140]]);
    expect(table.cells.get('1:1')).toEqual({ text: '1,234.50', value: 1234.5, style: { numFmt: '#,##0.00', align: 'right' } });
    expect(table.cells.get('1:2')).toEqual({ text: '2469', value: 2469, r1c1: '=R[0]C[-1]*2', style: { bold: true } });
    expect(table.cells.get('2:1')).toEqual({ text: 'TRUE', value: true });
    expect(table.cells.get('2:2')).toEqual({ text: '007', value: '007', style: { fill: '#FFFF00' } });
    expect(table.dropped).toBeUndefined();
  });

  it('places a relative formula where it goes', () => {
    const cell = table.cells.get('1:2');
    expect(cell && formulaAt(cell, 7, 4)).toBe('=C7*2');
    expect(cell && formulaAt(cell, 1, 1)).toBe('=#REF!*2');
  });
});

describe('readHtml from Excel', () => {
  const table = read(EXCEL);

  it('reads the classes of the style block, number formats and widths', () => {
    expect([table.rows, table.cols, table.colSizes]).toEqual([2, 2, [64, 128]]);
    const base = { font: 'Calibri', size: 11 };
    const line = { style: 'thin' };
    expect(table.cells.get('1:1')).toEqual({ text: '1,234.50', value: 1234.5, style: {
      ...base, numFmt: '#,##0.00', border: { top: line, right: line, bottom: line, left: line },
    } });
    expect(table.cells.get('1:2')).toEqual({ text: 'two\nlines', value: 'two\nlines', style: { ...base, numFmt: '@', bold: true, wrap: true } });
    expect(table.cells.get('2:1')).toEqual({ text: '2469', value: 2469, style: base });
    expect(table.cells.get('2:2')).toEqual({ text: 'FALSE', value: false, style: base });
  });

  it('says that the formulas of Excel were not taken', () => {
    expect(table.dropped).toEqual(['formulas']);
  });
});

describe('readHtml from LibreOffice', () => {
  it('reads sdval, sdnum and the old elements and attributes', () => {
    const table = read(LIBREOFFICE);
    expect([table.rows, table.cols, table.colSizes]).toEqual([2, 2, [85, 85]]);
    expect(table.cells.get('1:1')).toEqual({ text: '42.50', value: 42.5, style: {
      numFmt: '#,##0.00;[RED]-#,##0.00', font: 'Liberation Serif', color: '#FF0000', align: 'right', vAlign: 'middle',
    } });
    expect(table.cells.get('1:2')?.style).toEqual({ bold: true, italic: true, underline: true, strike: true, fill: '#00FF00', align: 'left' });
    expect(table.cells.get('2:1')?.value).toBe(true);
    expect(table.cells.get('2:2')).toEqual({ text: 'part bold' });
  });
});

describe('readHtml from a web page', () => {
  it('shows white space as a browser does and blocks as lines', () => {
    expect(texts(read(WEB_PAGE))).toEqual([['Item', 'Note'], ['Apple pie', 'first\nsecond  part\nx\ny']]);
    expect(read(WEB_PAGE).cells.get('1:1')?.style).toEqual({ bold: true });
  });

  it('gives null without a table', () => {
    expect(readHtml('<p>a</p>')).toBeNull();
    expect(readHtml('')).toBeNull();
    expect(readHtml('<table></table>')).toBeNull();
  });

  it('keeps cells after spans in their column', () => {
    const table = read('<table><tr><td rowspan=2>a</td><td colspan=2>b</td><td rowspan=3>c</td></tr>'
      + '<tr><td>d</td><td>e</td></tr><tr><td>f</td><td>g</td><td>h</td></tr></table>');
    expect(texts(table)).toEqual([['a', 'b', '', 'c'], ['', 'd', 'e', ''], ['f', 'g', 'h', '']]);
    expect(table.merges).toEqual([
      { top: 1, left: 1, bottom: 2, right: 1 }, { top: 1, left: 2, bottom: 1, right: 3 }, { top: 1, left: 4, bottom: 3, right: 4 },
    ]);
  });

  it('ends a row span with its row group and the table', () => {
    const table = read('<table><thead><tr><td rowspan=0>a</td></tr><tr><td>b</td></tr></thead>'
      + '<tbody><tr><td rowspan=9>c</td></tr></tbody></table>');
    expect(texts(table)).toEqual([['a', ''], ['', 'b'], ['c', '']]);
    expect(table.merges).toEqual([{ top: 1, left: 1, bottom: 2, right: 1 }]);
  });

  it('takes the text of a nested table and puts several tables below each other', () => {
    const table = read('<table><tr><td>out<table><tr><td>in</td><td>ner</td></tr></table></td></tr></table>'
      + '<p>between</p><table><tr><td>1</td><td>2</td></tr></table>');
    expect(texts(table)).toEqual([['out\nin ner', ''], ['1', '2']]);
  });

  it('runs no script, loads nothing and skips what is not shown', () => {
    const fetched = spyOn(globalThis, 'fetch');
    const table = read('<script>window.__ran = 1</script>'
      + '<table><tr><td onclick="window.__ran = 2">a<img src="https://example.test/x.png" onerror="window.__ran = 3">'
      + '<script>window.__ran = 4</script><span style="display:none">hidden</span></td></tr>'
      + '<tr style="display:none"><td>no</td></tr></table>');
    expect(texts(table)).toEqual([['a']]);
    expect(table.dropped).toEqual(['images']);
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it('keeps __proto__ and odd class names as plain text', () => {
    const table = read('<style>.__proto__ {color:red} .constructor {font-weight:bold}</style>'
      + '<table><tr><td class="__proto__ constructor toString" data-sheets-value=\'{"__proto__":{"3":1},"1":3}\'>x</td></tr></table>');
    expect(table.cells.get('1:1')).toEqual({ text: 'x', style: { color: '#FF0000', bold: true } });
    expect(({} as { color?: string }).color).toBeUndefined();
  });
});

describe('readHtml of odd but valid HTML', () => {
  it('takes a width that rounds to nothing as no width', () => {
    const cols = (...widths: string[]) => `<table><colgroup>${widths.map((w) => `<col width="${w}">`).join('')}</colgroup>`
      + '<tr><td>a</td><td>b</td></tr></table>';
    expect(read(cols('0.4', '80')).colSizes).toEqual([undefined, 80]);
    expect(read(cols('0.4')).colSizes).toBeUndefined();
  });

  it('hides DISPLAY:NONE and keeps the lines of WHITE-SPACE:PRE', () => {
    const table = read('<table><tr><td style="WHITE-SPACE: PRE">a\nb<span STYLE="DISPLAY: NONE">no</span></td></tr></table>');
    expect(texts(table)).toEqual([['a\nb']]);
  });

  it('applies a rule for TD written in capitals', () => {
    const table = read('<style>TD {color:red} Td.A {font-weight:bold}</style><table><tr><td class="A">x</td></tr></table>');
    expect(table.cells.get('1:1')?.style).toEqual({ color: '#FF0000', bold: true });
  });

  it('gives the class that stands later in the stylesheet the last word', () => {
    const table = read('<style>.b {color:blue; font-style:italic} .a {color:red}</style>'
      + '<table><tr><td class="a b">x</td><td class="b a">y</td></tr></table>');
    for (const key of ['1:1', '1:2']) expect(table.cells.get(key)?.style).toEqual({ color: '#FF0000', italic: true });
  });

  it('takes an empty string of Google Sheets as no value', () => {
    const table = read('<table><tr><td data-sheets-value=\'{"1":2,"2":""}\'>x</td></tr></table>');
    expect(table.cells.get('1:1')).toEqual({ text: 'x' });
  });
});

describe('readHtml of what toHtml wrote', () => {
  it('gives texts, values, styles, merges and widths back', () => {
    const table: ClipTable = {
      rows: 2, cols: 3, colSizes: [90, 100, 110], merges: [{ top: 2, left: 1, bottom: 2, right: 3 }],
      cells: new Map([
        ['1:1', { text: ' a  b\nc ', value: ' a  b\nc ' }],
        ['1:2', { text: '12%', value: 0.12, style: { numFmt: '0%', font: "O'Brien", size: 9.5, italic: true, align: 'center' } }],
        ['1:3', { text: 'x', value: 'x', style: { wrap: true, vAlign: 'top', color: '#123456', fill: '#ABCDEF', border: {
          top: { style: 'thin' }, right: { style: 'medium', color: '#000000' }, bottom: { style: 'thick' }, left: { style: 'double' },
        } } }],
        ['2:1', { text: '<b>&amp;', value: '<b>&amp;', style: { bold: true, underline: true, strike: true } }],
      ]),
    };
    expect(read(toHtml(table))).toEqual(table);
  });

  it('keeps line breaks at the end of a text and spaces beside them', () => {
    const written = ['a\n', '\n', 'a\n\n', 'a \nb', 'a\n b'];
    const table: ClipTable = {
      rows: 1, cols: written.length, merges: [],
      cells: new Map(written.map((text, i) => [`1:${i + 1}`, { text }])),
    };
    expect(texts(read(toHtml(table)))).toEqual([written]);
  });
});

describe('readHtml of hostile input', () => {
  it('names what it could not take over', () => {
    const spans = read(`<table>${`<tr>${'<td rowspan=65534 colspan=1000>a</td>'.repeat(10)}</tr>`.repeat(150)}</table>`);
    expect([spans.rows, spans.dropped]).toEqual([150, ['merges']]);
    const cols = read(`<table><tr>${'<td></td>'.repeat(MAX_COLS + 2)}</tr></table>`);
    expect([cols.cols, cols.dropped]).toEqual([MAX_COLS, ['columns']]);
    const long = read(`<table><tr><td>${'x'.repeat(MAX_TEXT + 9)}</td></tr></table>`);
    expect([long.cells.get('1:1')?.text.length, long.dropped]).toEqual([MAX_TEXT, ['text']]);
  });

  it('reads the style of a row once, not once for each of its cells', () => {
    const row = `color:red;${'a:b;'.repeat(100_000)}`;
    const table = read(`<table><tr style="${row}">${'<td>a</td>'.repeat(3_000)}</tr></table>`);
    expect(table.cells.get('1:3000')).toEqual({ text: 'a', style: { color: '#FF0000' } });
  });

  it('cuts a value in an attribute as it cuts a text', () => {
    const table = read(`<table><tr><td x:str="${'v'.repeat(MAX_TEXT + 9)}">t</td></tr></table>`);
    expect(table.cells.get('1:1')?.value).toBe('v'.repeat(MAX_TEXT));
    expect(table.dropped).toEqual(['text']);
  });

  it('reads deeply nested elements', () => {
    const table = read(`<table><tr><td>${'<span>'.repeat(3_000)}deep${'</span>'.repeat(3_000)}</td></tr></table>`);
    expect(texts(table)).toEqual([['deep']]);
  });
});
