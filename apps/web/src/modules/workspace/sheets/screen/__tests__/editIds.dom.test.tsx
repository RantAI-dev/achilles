import { act } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { mount, person, room, useGridSize } from './support/mount';

useGridSize(beforeAll, afterAll);

/** Ada has the screen; Bea changes the same document from elsewhere. */
async function two(fill?: Parameters<typeof room>[0]) {
  const sheet = await mount(room(fill));
  const bea = await person(sheet.h, 'bea');
  const bearActs = async (write: (model: ReturnType<typeof bea.model>) => void) => {
    act(() => write(bea.model()));
    await sheet.settle(180);
  };
  return { sheet, bea, bearActs };
}

describe('an edit and other people', () => {
  it('moves along when a row is inserted above it', async () => {
    const { sheet, bearActs } = await two();
    sheet.click(3, 2);
    sheet.type('mine');
    await bearActs((model) => model.actions.insertRows('s1', 1, 2));

    expect(sheet.nameBox().value).toBe('B5');
    expect(sheet.input().value).toBe('mine');
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(5, 2)).toBe('mine');
    expect(sheet.stored(3, 2)).toBeUndefined();
  });

  it('moves the references of an open formula with the rows', async () => {
    const { sheet, bearActs } = await two((model) => model.actions.setCells('s1', [[2, 1, 7]]));
    sheet.click(1, 3);
    sheet.type('=A2+');
    await bearActs((model) => model.actions.insertRows('s1', 1, 1));

    expect(sheet.input().value).toBe('=A3+');
    expect(sheet.input().selectionStart).toBe(4);
    sheet.type('=A3+1');
    sheet.key('Enter');
    await sheet.settle();
    expect(sheet.stored(2, 3)).toBe('=`r2,c1`+1');
  });

  it('moves the references of an open formula only after a composition', async () => {
    const { sheet, bearActs } = await two();
    sheet.click(1, 3);
    sheet.type('=A2+');
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.compositionStart(sheet.input());
    sheet.type('=A2+"に');
    await bearActs((model) => model.actions.insertRows('s1', 1, 1));
    expect(sheet.text.retargets).toHaveLength(0);
    expect(sheet.input().value).toBe('=A2+"に');

    fireEvent.compositionEnd(sheet.input());
    await sheet.settle();
    expect(sheet.input().value).toBe('=A3+"に');
  });

  for (const [what, write] of [
    ['row', (model: import('../../model/types').SheetModel) => void model.actions.deleteRows('s1', 2, 2)],
    ['column', (model: import('../../model/types').SheetModel) => void model.actions.deleteCols('s1', 2, 2)],
    ['sheet', (model: import('../../model/types').SheetModel) => void model.actions.deleteSheet('s1')],
  ] as const) {
    it(`writes nothing and offers the text when its ${what} is deleted`, async () => {
      const { sheet, bearActs } = await two((model) => model.actions.addSheet('Second'));
      sheet.click(2, 2);
      sheet.type('half a thought');
      await bearActs(write);

      const notice = sheet.getByRole('region', { name: 'Notices' });
      expect(notice.textContent).toContain('half a thought');
      expect(notice.textContent).toContain('not saved');
      expect(sheet.getByRole('button', { name: 'Copy text' })).toBeDefined();
      expect(sheet.input().value).not.toBe('half a thought');
      sheet.key('Enter');
      await sheet.settle();
      expect(sheet.serverModel((model) => model.raw.order.flatMap((id) => [...model.raw.sheets.get(id)!.cells.values()]))).toEqual([]);
    });
  }

  it('closes without writing when the right to edit goes', async () => {
    const { sheet } = await two();
    sheet.type('too late');
    act(() => sheet.h.room.setRole('ada', 'viewer'));
    await sheet.settle(180);

    expect(sheet.getByRole('region', { name: 'Notices' }).textContent).toContain('too late');
    expect(sheet.stored(1, 1)).toBeUndefined();
    expect(sheet.input().readOnly).toBe(true);

    act(() => sheet.getByRole('button', { name: 'Dismiss' }).click());
    expectAbsent(sheet.queryByRole('button', { name: 'Copy text' }));
  });
});
