import { act, fireEvent } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../../test/expectAbsent';
import type { SheetModel } from '../../model/types';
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

// What is composed must never land in another cell than the one the composition began in.
describe('a composition and a change of what is shown', () => {
  const contents = (sheet: Awaited<ReturnType<typeof two>>['sheet']) =>
    sheet.serverModel((model) =>
      model.raw.order.flatMap((id) => [...model.raw.sheets.get(id)!.cells.values()].map((value) => [model.raw.sheets.get(id)!.name, value])),
    );
  const selected = (sheet: Awaited<ReturnType<typeof two>>['sheet']) => sheet.getByRole('tab', { selected: true }).textContent;

  async function composing() {
    const given = await two((model) => {
      model.actions.addSheet('Second');
      model.actions.addSheet('Third');
    });
    given.sheet.click(2, 2);
    given.sheet.type('に');
    fireEvent.compositionStart(given.sheet.input());
    given.sheet.type('にほん');
    return given;
  }

  /** A formula that is pointing at another sheet, with a composition open in the formula bar. */
  async function composingAway() {
    const given = await two((model) => {
      model.actions.addSheet('Second');
      model.actions.addSheet('Third');
    });
    given.sheet.click(2, 2);
    given.sheet.type('=');
    fireEvent.click(given.sheet.getByRole('tab', { name: 'Second' }));
    fireEvent.focus(given.sheet.bar());
    fireEvent.compositionStart(given.sheet.bar());
    fireEvent.change(given.sheet.bar(), { target: { value: '=(に' } });
    expect(selected(given.sheet)).toBe('Second');
    return given;
  }

  it('stays on its cell when a row is inserted above', async () => {
    const { sheet, bearActs } = await composing();
    await bearActs((model) => model.actions.insertRows('s1', 1, 1));
    expect(sheet.nameBox().value).toBe('B3');
    fireEvent.compositionEnd(sheet.input());
    await sheet.settle();
    sheet.key('Enter');
    await sheet.settle();
    expect(contents(sheet)).toEqual([['Sheet1', 'にほん']]);
    expect(sheet.stored(3, 2)).toBe('にほん');
  });

  it.each([
    ['row', (model: SheetModel) => void model.actions.deleteRows('s1', 2, 2)],
    ['sheet', (model: SheetModel) => void model.actions.deleteSheet('s1')],
  ] as const)('ends the edit when its %s is deleted', async (_what, write) => {
    const { sheet, bearActs } = await composing();
    await bearActs(write);
    expect(sheet.getByRole('region', { name: 'Notices' }).textContent).toContain('にほん');
    fireEvent.compositionEnd(sheet.input());
    await sheet.settle();
    expect(contents(sheet)).toEqual([]);
  });

  it('writes it in its own cell before another tab is shown', async () => {
    const { sheet } = await composing();
    fireEvent.click(sheet.getByRole('tab', { name: 'Second' }));
    await sheet.settle();
    expect(selected(sheet)).toBe('Second');
    expect(contents(sheet)).toEqual([['Sheet1', 'にほん']]);
  });

  it('keeps the shown sheet while a composed formula cannot be written', async () => {
    const { sheet } = await composingAway();
    fireEvent.click(sheet.getByRole('tab', { name: 'Third' }));
    await sheet.settle();
    expect(selected(sheet)).toBe('Second');
    expect(sheet.bar().value).toBe('=(に');
    expect(contents(sheet)).toEqual([]);
  });

  it('ends the edit before another sheet takes the place of a shown one that is deleted', async () => {
    const { sheet, bearActs } = await composingAway();
    await bearActs((model) => model.actions.deleteSheet(model.raw.order[1]));
    expect(selected(sheet)).not.toBe('Second');
    expect(sheet.getByRole('region', { name: 'Notices' }).textContent).toContain('=(に');
    fireEvent.compositionEnd(sheet.bar());
    await sheet.settle();
    expect(contents(sheet)).toEqual([]);
    expect(sheet.bar().value).toBe('');
  });
});
