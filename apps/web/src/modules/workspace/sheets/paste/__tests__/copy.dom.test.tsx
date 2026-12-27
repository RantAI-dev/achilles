// What Ctrl+C puts on the clipboard.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { OWN_TYPE, readClipboard } from '../../clipboard/clipboard';
import { useGridSize } from '../../screen/__tests__/support/mount';
import { callout, copy, data, filled, header, open, ownOf, select, type Fill } from './support';

useGridSize(beforeAll, afterAll);

const table: Fill = (model, sheet) => {
  model.actions.setCells(sheet, [[1, 1, 1234.5], [1, 2, "'=not"], [2, 1, 'name'], [3, 3, true]]);
  model.actions.setStyle(sheet, { top: 1, left: 1, bottom: 1, right: 1 }, { bold: true, numFmt: '#,##0.00' });
  model.actions.merge(sheet, { top: 2, left: 1, bottom: 2, right: 2 });
  model.actions.resizeCols(sheet, 2, 2, 180);
};

const read = (clip: DataTransfer) => {
  const found = readClipboard(clip);
  if (found.kind !== 'table') throw new Error('nothing on the clipboard');
  return found.table;
};

describe('copy', () => {
  test('writes contents, shown text, styles, merges, widths and where it came from', async () => {
    const view = await open(filled(table));
    select(view, 1, 1, 2, 2);
    const clip = copy(view);
    expect([...clip.types].sort()).toEqual([OWN_TYPE, 'text/html', 'text/plain'].sort());
    const got = read(clip);
    expect([got.rows, got.cols, got.merges, got.colSizes]).toEqual([2, 2, [{ top: 2, left: 1, bottom: 2, right: 2 }], [undefined, 180]]);
    expect(got.cells.get('1:1')).toMatchObject({ stored: 1234.5, value: 1234.5, style: { bold: true, numFmt: '#,##0.00' } });
    expect(got.cells.get('1:1')?.text).toBe(view.cell(1, 1));
    expect(got.cells.get('1:2')).toEqual({ stored: "'=not", value: '=not', text: '=not' });
    expect(got.cells.get('2:1')).toMatchObject({ stored: 'name', text: 'name' });
    const sheet = view.serverModel((model) => model.raw.order[0]);
    expect(got.source).toMatchObject({ document: view.me.session.assetId, sheet, area: { top: 1, left: 1, bottom: 2, right: 2 }, cut: false });
    expect(got.source?.copyId).toBeTruthy();
  });

  test('writes a formula as stored, as shown and with its result', async () => {
    const view = await open(filled((model, sheet) => model.actions.setCells(sheet, [[1, 1, 2]])));
    select(view, 1, 2);
    view.type('=A1*3');
    view.key('Enter');
    await view.settle(180);
    select(view, 1, 2);
    const got = read(copy(view)).cells.get('1:1');
    expect(got).toMatchObject({ formula: '=A1*3', value: 6, text: '6' });
    expect(got?.stored).toBe(view.stored(1, 2) as string);
  });

  test('leaves out the text of a formula that the text functions hand back with its ids', async () => {
    const view = await open(filled((model, sheet) => model.actions.setCells(sheet, [[1, 1, 2]])));
    select(view, 1, 2);
    view.type('=A1*3');
    view.key('Enter');
    await view.settle(180);
    view.text.toA1 = (stored) => stored;
    select(view, 1, 2);
    const got = read(copy(view)).cells.get('1:1');
    expect(got).toMatchObject({ value: 6, text: '6' });
    expect(got?.formula).toBeUndefined();
  });

  test('of whole columns takes the used rows only', async () => {
    const view = await open(filled(table));
    header(view, 'col', 1);
    header(view, 'col', 2, { shiftKey: true });
    const got = read(copy(view));
    expect([got.rows, got.cols, got.source?.area]).toEqual([3, 2, { top: 1, left: 1, bottom: 3, right: 2 }]);
  });

  test('of whole rows takes the used columns only', async () => {
    const view = await open(filled(table));
    header(view, 'row', 1);
    const got = read(copy(view));
    expect([got.rows, got.cols]).toEqual([1, 3]);
  });

  test('of a selection too large for the clipboard is refused at the cell and puts nothing there', async () => {
    const long = 'x'.repeat(32_000);
    const view = await open(filled((model, sheet) => model.actions.setCells(sheet, Array.from({ length: 200 }, (_, i) => [i + 1, 1, long]))));
    header(view, 'col', 1);
    const clip = data({ 'text/plain': 'before' });
    const event = fireEvent.copy(view.input(), { clipboardData: clip });
    await view.settle();
    expect(event).toBe(false);
    expect([...clip.types]).toEqual(['text/plain']);
    expect(clip.getData('text/plain')).toBe('before');
    expect(callout(view)).toBe('This selection is too large to copy. Select less and try again.');
  });

  test('marks its own HTML, so that a later read of the clipboard can know it', async () => {
    const view = await open(filled(table));
    select(view, 1, 1);
    const clip = copy(view);
    expect(clip.getData('text/html')).toContain(`data-achilles-copy="${ownOf(clip).source.copyId}"`);
  });
});
