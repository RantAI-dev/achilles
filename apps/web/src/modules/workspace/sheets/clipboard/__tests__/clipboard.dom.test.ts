import { afterAll, describe, expect, it } from 'bun:test';
import { OWN_TYPE, readClipboard, writeClipboard } from '../clipboard';
import type { ClipTable } from '../types';
import { attachDom, detachDom } from '../../../../../test/dom';

// Nothing is rendered, so the file does without the `.tsx` preload and its Testing Library.
attachDom();
afterAll(detachDom);

function data(types: Record<string, string> = {}): DataTransfer {
  const held = new Map(Object.entries(types));
  return {
    getData: (type: string) => held.get(type) ?? '',
    setData: (type: string, value: string) => { held.set(type, value); },
    get types() { return [...held.keys()]; },
  } as unknown as DataTransfer;
}

const table: ClipTable = {
  rows: 1, cols: 2, colSizes: [90, 100], merges: [],
  source: { document: 'd', sheet: 's', area: { top: 1, left: 1, bottom: 1, right: 2 }, cut: false, copyId: 'c' },
  cells: new Map([
    ['1:1', { stored: 5, value: 5, text: '5.00', style: { numFmt: '0.00' } }],
    ['1:2', { stored: '=`r1,c1`', formula: '=A1', value: 5, text: '5' }],
  ]),
};
const HTML = '<table><tr><td><b>html</b></td></tr></table>';

describe('writeClipboard', () => {
  it('writes the three types', () => {
    const clip = data();
    writeClipboard(clip, table);
    expect([...clip.types].sort()).toEqual([OWN_TYPE, 'text/html', 'text/plain'].sort());
    expect(OWN_TYPE).toBe('application/x-achilles-sheet+json');
    expect(clip.getData('text/plain')).toBe('5.00\t5');
    expect(clip.getData('text/html')).toContain('<table');
  });
});

describe('readClipboard', () => {
  const written = () => {
    const clip = data();
    writeClipboard(clip, table);
    return clip;
  };

  it('reads our own format first', () => {
    expect(readClipboard(written())).toEqual({ kind: 'table', table });
  });

  it('reads HTML with a table next, then text', () => {
    const html = readClipboard(data({ 'text/html': HTML, 'text/plain': 'plain', [OWN_TYPE]: '{' }));
    expect(html.kind === 'table' && html.table.cells.get('1:1')).toEqual({ text: 'html', style: { bold: true } });
    const text = readClipboard(data({ 'text/html': '<p>no table</p>', 'text/plain': 'a\tb' }));
    expect(text.kind === 'table' && [text.table.rows, text.table.cols]).toEqual([1, 2]);
  });

  it('takes only the shown texts when plain', () => {
    const plain = readClipboard(written(), { plain: true });
    expect(plain).toEqual({ kind: 'table', table: {
      rows: 1, cols: 2, merges: [], cells: new Map([['1:1', { text: '5.00' }], ['1:2', { text: '5' }]]),
    } });
  });

  it('gives nothing for an image or a file alone', () => {
    expect(readClipboard(data({ Files: '' }))).toEqual({ kind: 'nothing' });
    expect(readClipboard(data({ Files: '', 'text/html': '<img src="x.png">' }))).toEqual({ kind: 'nothing' });
    expect(readClipboard(data({ 'text/html': '<table><tr><td><img src="x.png"></td></tr></table>' }))).toEqual({ kind: 'nothing' });
    expect(readClipboard(data())).toEqual({ kind: 'nothing' });
  });
});
