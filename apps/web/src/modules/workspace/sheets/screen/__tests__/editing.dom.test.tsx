import { fireEvent } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { mount, room, useGridSize } from './support/mount';
import { StandInText } from './support/standInText';

useGridSize(beforeAll, afterAll);

describe('editing a cell', () => {
  it('writes a typed number and shows it', async () => {
    const sheet = await mount();
    sheet.click(2, 2);
    sheet.type('12,5');
    sheet.type('1,250');
    sheet.key('Enter');
    await sheet.settle(180);

    expect(sheet.stored(2, 2)).toBe(1250);
    expect(sheet.cell(2, 2)).toBe('1250');
    expect(sheet.nameBox().value).toBe('B3');
  });

  it('sets the number format of what was typed together with the value', async () => {
    const sheet = await mount();
    sheet.type('50%');
    sheet.key('Enter');
    await sheet.settle();

    expect(sheet.stored(1, 1)).toBe(0.5);
    expect(sheet.serverModel((model) => model.view('s1').styleAt(1, 1)?.numFmt)).toContain('%');

    sheet.key('z', { ctrlKey: true });
    await sheet.settle();
    expect(sheet.stored(1, 1)).toBeUndefined();
    expect(sheet.serverModel((model) => model.view('s1').styleAt(1, 1)?.numFmt)).toBeUndefined();
  });

  it('stores a formula with ids and shows its value', async () => {
    const sheet = await mount(room((model) => model.actions.setCells('s1', [[1, 1, 4]])));
    sheet.click(1, 2);
    sheet.type('=A1+1');
    sheet.key('Enter');
    await sheet.settle(180);

    expect(sheet.stored(1, 2)).toBe('=`r1,c1`+1');
    expect(sheet.cell(1, 2)).toBe('5');
  });

  it('keeps a formula that cannot be read in the editor and says why', async () => {
    const sheet = await mount();
    sheet.type('=SUM(A1))');
    sheet.key('Enter');
    await sheet.settle();

    expect(sheet.getByRole('alert').textContent).toContain('This formula cannot be read');
    expect(sheet.input().value).toBe('=SUM(A1))');
    expect(sheet.nameBox().value).toBe('A1');
    expect(sheet.stored(1, 1)).toBeUndefined();

    sheet.type('=SUM(A2)');
    expectAbsent(sheet.queryByRole('alert'));
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(1, 1)).toBe('=SUM(`r2,c1`)');
  });

  it('gives the old content back on Escape', async () => {
    const sheet = await mount(room((model) => model.actions.setCells('s1', [[1, 1, 'old']])));
    sheet.type('new');
    sheet.key('Escape');
    await sheet.settle(180);

    expect(sheet.stored(1, 1)).toBe('old');
    expect(sheet.cell(1, 1)).toBe('old');
    expect(sheet.bar().value).toBe('old');
  });

  it('opens with the content as it is typed: the edit text, a formula in A1 form', async () => {
    const sheet = await mount(
      room((model) => {
        model.actions.setCells('s1', [[1, 1, 0.25], [2, 1, '=`r1,c1`*2']]);
        model.actions.setStyle('s1', { top: 1, left: 1, bottom: 1, right: 1 }, { numFmt: '0%' });
      }),
    );
    sheet.key('F2');
    expect(sheet.input().value).toBe('25%');
    sheet.key('Escape');

    sheet.click(2, 1);
    sheet.key('F2');
    expect(sheet.input().value).toBe('=A1*2');
    expect(sheet.bar().value).toBe('=A1*2');
  });

  it('writes nothing when what was opened was not changed', async () => {
    const sheet = await mount(room((model) => model.actions.setCells('s1', [[1, 1, "'007"]])));
    const before = sheet.h.room.doc.store.clients.size;
    sheet.key('F2');
    sheet.key('Enter');
    await sheet.settle();

    expect(sheet.stored(1, 1)).toBe("'007");
    expect(sheet.h.room.doc.store.clients.size).toBe(before);
  });

  it('edits everything but formulas while the text functions load', async () => {
    const text = new StandInText('loading');
    const sheet = await mount(room((model) => model.actions.setCells('s1', [[1, 1, '=1+1'], [2, 1, 'plain']]), text));
    sheet.key('F2');
    expect(sheet.input().value).not.toContain('=');
    expect(sheet.getByRole('alert').textContent).toContain('Formulas cannot be edited now');

    sheet.click(2, 1);
    sheet.key('F2');
    sheet.type('plainer');
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(2, 1)).toBe('plainer');

    sheet.type('=A1');
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(3, 1)).toBeUndefined();
    expect(sheet.getByRole('alert').textContent).toContain('Formulas cannot be edited now');
  });

  it('stays on its sheet when a tab is clicked and the formula cannot be written', async () => {
    const sheet = await mount(room((model) => void model.actions.addSheet('Second')));
    // Cannot be read, and not at a place a reference could be pointed into.
    sheet.type('=SUM(A1))');
    fireEvent.click(sheet.getByRole('tab', { name: 'Second' }));
    await sheet.settle();

    expect(sheet.getByRole('tab', { selected: true }).textContent).toBe('Sheet1');
    expect(sheet.getByRole('alert').textContent).toContain('This formula cannot be read');
    expect(sheet.input().value).toBe('=SUM(A1))');
  });
});
