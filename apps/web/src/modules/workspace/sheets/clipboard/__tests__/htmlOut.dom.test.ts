import { afterAll, describe, expect, it } from 'bun:test';
import { toHtml } from '../htmlOut';
import { MAX_COLS, MAX_ROWS, MAX_TEXT } from '../limits';
import type { ClipCell, ClipTable } from '../types';
import { attachDom, detachDom } from '../../../../../test/dom';

// Nothing is rendered, so the file does without the `.tsx` preload and its Testing Library.
attachDom();
afterAll(detachDom);

const table = (cells: [string, ClipCell][], extra: Partial<ClipTable> = {}): ClipTable =>
  ({ rows: 1, cols: 1, cells: new Map(cells), merges: [], ...extra });
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const cellsOf = (html: string) => [...parse(html).querySelectorAll('td')];

describe('toHtml', () => {
  it('writes one table with every row and the shown texts', () => {
    const doc = parse(toHtml(table([['1:1', { text: 'a' }], ['2:2', { text: 'd' }]], { rows: 2, cols: 2 })));
    expect(doc.querySelectorAll('table').length).toBe(1);
    expect([...doc.querySelectorAll('tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)))
      .toEqual([['a', ''], ['', 'd']]);
  });

  it('escapes text and every attribute', () => {
    const nasty = '"><img src=x onerror=alert(1)> & \'';
    const html = toHtml(table([['1:1', {
      text: nasty, value: nasty, style: { font: nasty, numFmt: nasty, color: 'red" onclick="x' },
    }]]));
    const [td] = cellsOf(html);
    expect(parse(html).querySelectorAll('img').length).toBe(0);
    expect(td.textContent).toBe(nasty);
    expect(JSON.parse(td.getAttribute('data-sheets-value') ?? '')).toEqual({ 1: 2, 2: nasty });
    expect(JSON.parse(td.getAttribute('data-sheets-numberformat') ?? 'null')).toBeNull();
    expect(td.getAttributeNames().sort()).toEqual(['data-sheets-value', 'style', 'x:str']);
    expect(td.getAttribute('style')).not.toContain('onclick');
  });

  it('writes styles as inline CSS', () => {
    const [td] = cellsOf(toHtml(table([['1:1', { text: 'x', style: {
      font: 'Fira Sans', size: 12, bold: true, italic: true, underline: true, strike: true, wrap: true,
      color: '#112233', fill: '#FFEE00', align: 'right', vAlign: 'top',
      border: { top: { style: 'thick', color: '#FF0000' }, left: { style: 'dotted' } },
    } }]])));
    expect(td.getAttribute('style')).toBe(
      "font-family:'Fira Sans';font-size:12pt;font-weight:bold;font-style:italic;text-decoration:underline line-through;"
      + 'color:#112233;background-color:#FFEE00;text-align:right;vertical-align:top;white-space:pre-wrap;'
      + 'border-top:3px solid #FF0000;border-left:1px dotted',
    );
  });

  it('writes values where Google Sheets and Excel read them', () => {
    const [number, truth, word, none] = cellsOf(toHtml(table([
      ['1:1', { text: '1,234.50', value: 1234.5, style: { numFmt: '#,##0.00' } }],
      ['1:2', { text: 'FALSE', value: false }],
      ['1:3', { text: '007', value: '007' }],
      ['1:4', { text: '#DIV/0!' }],
    ], { cols: 4 })));
    expect(number.getAttribute('x:num')).toBe('1234.5');
    expect(number.getAttribute('data-sheets-value')).toBe('{"1":3,"3":1234.5}');
    expect(number.getAttribute('data-sheets-numberformat')).toBe('{"1":2,"2":"#,##0.00","3":1}');
    expect(number.getAttribute('style')).toBe('mso-number-format:"#,##0.00"');
    expect(truth.getAttribute('x:bool')).toBe('FALSE');
    expect(truth.getAttribute('data-sheets-value')).toBe('{"1":4,"4":0}');
    expect(word.hasAttribute('x:str')).toBe(true);
    expect(word.getAttribute('data-sheets-value')).toBe('{"1":2,"2":"007"}');
    expect(none.getAttributeNames()).toEqual([]);
  });

  it('writes nothing where the HTML would be longer than is read', () => {
    const long = { text: 'x'.repeat(MAX_TEXT) };
    const cells = Array.from({ length: 600 }, (_, i): [string, ClipCell] => [`1:${i + 1}`, long]);
    expect(toHtml(table(cells, { cols: 600 })).length).toBe(0);
    expect(toHtml(table([], { rows: MAX_ROWS, cols: MAX_COLS })).length).toBe(0);
  });

  it('writes merges as spans and leaves the covered cells out', () => {
    const html = toHtml(table([['1:1', { text: 'm' }], ['1:3', { text: 'r' }]], {
      rows: 2, cols: 3, merges: [{ top: 1, left: 1, bottom: 2, right: 2 }],
    }));
    const rows = [...parse(html).querySelectorAll('tr')].map((tr) => [...tr.querySelectorAll('td')]);
    expect(rows.map((row) => row.length)).toEqual([2, 1]);
    expect([rows[0][0].getAttribute('colspan'), rows[0][0].getAttribute('rowspan')]).toEqual(['2', '2']);
  });

  it('writes column widths, line breaks and runs of spaces', () => {
    const html = toHtml(table([['1:1', { text: 'a\nb' }], ['1:2', { text: '  two  ' }]], { cols: 2, colSizes: [120, undefined] }));
    const cols = [...parse(html).querySelectorAll('col')];
    expect(cols.map((col) => col.getAttribute('width'))).toEqual(['120', null]);
    const [broken, spaced] = cellsOf(html);
    expect(broken.querySelectorAll('br').length).toBe(1);
    expect(broken.querySelector('br')?.getAttribute('style')).toBe('mso-data-placement:same-cell');
    expect(spaced.getAttribute('style')).toBe('white-space:pre');
    expect(spaced.textContent).toBe('  two  ');
  });
});
