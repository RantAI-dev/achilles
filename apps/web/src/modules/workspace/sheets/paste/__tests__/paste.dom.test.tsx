// Ctrl+V: our own copy, a copy of another document, and what other applications put there.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EXCEL, GOOGLE_SHEETS } from '../../clipboard/__tests__/fixtures/appTables';
import { useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { StandInText } from '../../screen/__tests__/support/standInText';
import { copy, data, elsewhere, filled, notices, open, paste, select, sheetOf, type Fill } from './support';

useGridSize(beforeAll, afterAll);

const numbers: Fill = (model, sheet) => {
  model.actions.setCells(sheet, [[1, 1, 2], [2, 1, 5], [3, 1, 7], [4, 1, 11]]);
  model.actions.setStyle(sheet, { top: 1, left: 2, bottom: 1, right: 2 }, { bold: true, fill: '#FFFF00' });
};

/** Types a formula into a cell. */
async function formula(view: Mounted, row: number, col: number, text: string): Promise<void> {
  select(view, row, col);
  view.type(text);
  view.key('Enter');
  await view.settle(180);
}

/** The formula of a cell as the bar shows it. */
const shown = (view: Mounted, row: number, col: number): string => {
  select(view, row, col);
  return view.bar().value;
};

const styleAt = (view: Mounted, row: number, col: number) => sheetOf(view, (model, sheet) => model.view(sheet).styleAt(row, col));

describe('a paste of our own copy', () => {
  test('moves the references of formulas and takes values and styles along', async () => {
    const view = await open(filled(numbers));
    await formula(view, 1, 2, '=A1*3');
    select(view, 1, 1, 1, 2);
    const clip = copy(view);
    select(view, 3, 1);
    await paste(view, clip);
    expect([view.stored(3, 1), shown(view, 3, 2)]).toEqual([2, '=A3*3']);
    expect(styleAt(view, 3, 2)).toEqual({ bold: true, fill: '#FFFF00' });
    expect(styleAt(view, 3, 1)).toBeUndefined();
    expect(notices(view)).toEqual([]);
  });

  test('takes the plain style along over a styled target', async () => {
    const view = await open(filled(numbers));
    select(view, 1, 1);
    const clip = copy(view);
    select(view, 1, 2);
    await paste(view, clip);
    expect([view.stored(1, 2), styleAt(view, 1, 2)]).toEqual([2, undefined]);
  });

  test('sets the merges of the copy and takes away those it covers', async () => {
    const view = await open(
      filled((model, sheet) => {
        model.actions.setCells(sheet, [[1, 1, 'head']]);
        model.actions.merge(sheet, { top: 1, left: 1, bottom: 1, right: 2 });
        model.actions.merge(sheet, { top: 4, left: 2, bottom: 5, right: 2 });
      }),
    );
    select(view, 1, 1);
    const clip = copy(view);
    select(view, 4, 1);
    await paste(view, clip);
    expect(sheetOf(view, (model, sheet) => model.view(sheet).merges)).toEqual([
      { top: 1, left: 1, bottom: 1, right: 2 },
      { top: 4, left: 1, bottom: 4, right: 2 },
    ]);
    expect(view.stored(4, 1)).toBe('head');
  });

  test('repeats over a selection that is a multiple of it', async () => {
    const view = await open(filled(numbers));
    select(view, 1, 1);
    const clip = copy(view);
    select(view, 6, 1, 7, 2);
    await paste(view, clip);
    expect([view.stored(6, 1), view.stored(6, 2), view.stored(7, 1), view.stored(7, 2)]).toEqual([2, 2, 2, 2]);
  });

  test('keeps a text that looks like a number or a formula a text', async () => {
    const view = await open(filled((model, sheet) => model.actions.setCells(sheet, [[1, 1, '007'], [1, 2, "'=A1"]])));
    select(view, 1, 1, 1, 2);
    const clip = copy(view);
    select(view, 3, 1);
    await paste(view, clip);
    expect([view.stored(3, 1), view.stored(3, 2)]).toEqual(['007', "'=A1"]);
  });
});

describe('a copy of another document', () => {
  async function copied(fill: Fill, typed: string, text?: StandInText) {
    const view = await open(filled(fill, text));
    await formula(view, 1, 2, typed);
    select(view, 1, 2);
    return { view, clip: elsewhere(copy(view)) };
  }

  test('takes its references from the shown formula', async () => {
    const { view, clip } = await copied(numbers, '=A1*3');
    // What the other document's ids are says nothing here.
    const own = JSON.parse(clip.getData('application/x-achilles-sheet+json'));
    own.cells[0][1].stored = '=`zz,zz`*3';
    clip.setData('application/x-achilles-sheet+json', JSON.stringify(own));
    select(view, 4, 3);
    await paste(view, clip);
    expect(shown(view, 4, 3)).toBe('=B4*3');
    expect(notices(view)).toEqual([]);
  });

  test('writes the value for a reference to a sheet that is not here', async () => {
    const { view, clip } = await copied(numbers, '=A1*3');
    const own = JSON.parse(clip.getData('application/x-achilles-sheet+json'));
    own.cells[0][1].formula = '=Gone!A1*3';
    clip.setData('application/x-achilles-sheet+json', JSON.stringify(own));
    select(view, 4, 3);
    await paste(view, clip);
    expect(view.stored(4, 3)).toBe(6);
    expect(notices(view)).toEqual(['Not everything was pasted: formulas (their values were pasted).']);
  });

  test('writes the value while formulas cannot be read', async () => {
    const text = new StandInText();
    const { view, clip } = await copied(numbers, '=A1*3', text);
    text.setStatus('failed');
    select(view, 4, 3);
    await paste(view, clip);
    expect(view.stored(4, 3)).toBe(6);
  });

  test('keeps a formula without references as it is', async () => {
    const { view, clip } = await copied(numbers, '=2*3');
    select(view, 4, 3);
    await paste(view, clip);
    expect(view.stored(4, 3)).toBe('=2*3');
  });
});

describe('a paste from another application', () => {
  test('places the formulas of Google Sheets where they land', async () => {
    const view = await open(filled());
    select(view, 3, 2);
    await paste(view, data({ 'text/html': GOOGLE_SHEETS, 'text/plain': '1,234.50\t2469\nTRUE\t007' }));
    expect([view.stored(3, 2), view.stored(4, 2), view.stored(4, 3)]).toEqual([1234.5, true, '007']);
    expect(shown(view, 3, 3)).toBe('=B3*2');
    expect(styleAt(view, 3, 2)).toEqual({ numFmt: '#,##0.00', align: 'right' });
    expect(styleAt(view, 3, 3)).toEqual({ bold: true });
    expect(notices(view)).toEqual([]);
  });

  test('writes the values of Google Sheets while formulas cannot be read', async () => {
    const view = await open(filled(() => {}, new StandInText('failed')));
    select(view, 3, 2);
    await paste(view, data({ 'text/html': GOOGLE_SHEETS }));
    expect(view.stored(3, 3)).toBe(2469);
    expect(notices(view)).toEqual(['Not everything was pasted: formulas (their values were pasted).']);
  });

  test('takes the values and styles of Excel and says what it could not', async () => {
    const view = await open(filled());
    select(view, 1, 1);
    await paste(view, data({ 'text/html': EXCEL }));
    expect([view.stored(1, 1), view.stored(1, 2), view.stored(2, 1), view.stored(2, 2)]).toEqual([1234.5, 'two\nlines', 2469, false]);
    expect(styleAt(view, 1, 2)).toMatchObject({ bold: true, wrap: true, numFmt: '@' });
    expect(notices(view)).toEqual(['Not everything was pasted: formulas (their values were pasted).']);
  });

  test('keeps a text of Excel that looks like a number a text', async () => {
    const view = await open(filled());
    select(view, 1, 1);
    const html = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><table><tr><td x:str>007</td><td>1,5</td></tr></table></html>';
    await paste(view, data({ 'text/html': html }));
    expect([view.stored(1, 1), view.stored(1, 2)]).toEqual(['007', '1,5']);
  });

  test('keeps the format that the text of a web page brings', async () => {
    const view = await open(filled((model, sheet) => model.actions.setStyle(sheet, { top: 2, left: 1, bottom: 2, right: 2 }, { numFmt: '#,##0' })));
    select(view, 1, 1);
    const row = '<tr><td>50%</td><td>12/23/2026</td></tr>';
    await paste(view, data({ 'text/html': `<table>${row}${row}</table>` }));
    // Row 2 had a format, which the paste replaces with that of what is pasted.
    const formats = [1, 2].map((line) => [styleAt(view, line, 1)?.numFmt, styleAt(view, line, 2)?.numFmt]);
    expect([view.stored(1, 1), view.stored(2, 1)]).toEqual([0.5, 0.5]);
    expect(formats[0][0]).toBe('0%');
    expect(formats[0][1] === undefined).toBe(false);
    expect(formats[1]).toEqual(formats[0]);
  });

  test('reads plain text as if it was typed', async () => {
    const view = await open(filled(numbers));
    select(view, 1, 3);
    await paste(view, data({ 'text/plain': '007\t=A1+1\t50%\tplain\n=SUM(\t\t\t' }));
    expect([view.stored(1, 3), shown(view, 1, 4), view.stored(1, 5), view.stored(1, 6)]).toEqual(['007', '=A1+1', 0.5, 'plain']);
    expect(styleAt(view, 1, 5)).toEqual({ numFmt: '0%' });
    expect(view.stored(2, 3)).toBe("'=SUM(");
    expect(notices(view)).toEqual(['Not everything was pasted: formulas (their values were pasted).']);
  });

  test('leaves the style of the target alone for plain text', async () => {
    const view = await open(filled(numbers));
    select(view, 1, 2);
    await paste(view, data({ 'text/plain': 'x' }));
    expect([view.stored(1, 2), styleAt(view, 1, 2)]).toEqual(['x', { bold: true, fill: '#FFFF00' }]);
  });

  test('writes the value of a formula the sheet refuses, and every other cell', async () => {
    const view = await open(filled());
    select(view, 1, 1);
    const deep = `=${'('.repeat(70)}1${')'.repeat(70)}`;
    const cell = (formulaText: string) =>
      `<td data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:1}" data-sheets-formula="${formulaText}">1</td>`;
    await paste(view, data({ 'text/html': `<table><tr>${cell(deep)}${cell('=1+1')}<td>after</td></tr></table>` }));
    expect([view.stored(1, 1), view.stored(1, 2), view.stored(1, 3)]).toEqual([1, '=1+1', 'after']);
    expect(notices(view)).toEqual(['Not everything was pasted: formulas (their values were pasted).']);
  });
});
