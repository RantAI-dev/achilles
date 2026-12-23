// A copy pasted after rows or columns before its source were inserted or deleted.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { OWN_TYPE } from '../../clipboard/clipboard';
import { useGridSize, type Mounted } from '../../screen/__tests__/support/mount';
import { other } from '../../screen/__tests__/support/others';
import type { SheetModel } from '../../model/types';
import { copy, cut, filled, open, ownOf, paste, select } from './support';

useGridSize(beforeAll, afterAll);

/** A formula typed into a cell and copied, with another person who writes to the sheet. */
async function copied(formula: string, row: number, col: number, take: typeof copy = copy) {
  const view = await open(filled());
  select(view, row, col);
  view.type(formula);
  view.key('Enter');
  await view.settle(180);
  select(view, row, col);
  const clip = take(view);
  await view.settle();
  const grace = await other(view);
  const sheet = view.serverModel((model) => model.raw.order[0]);
  const write = (act: (model: SheetModel, sheet: string) => void) => grace((model) => act(model, sheet));
  return { view, clip, write };
}

async function pastedAt(view: Mounted, clip: DataTransfer, row: number, col: number): Promise<string> {
  select(view, row, col);
  await paste(view, clip, 180);
  select(view, row, col);
  return view.bar().value;
}

describe('a copy whose source has moved', () => {
  test('moves its references by the way from where the source is now, after a row above', async () => {
    const { view, clip, write } = await copied('=A2*3', 2, 2);
    await write((model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A6*3');
  });

  test('does so after a row above was deleted', async () => {
    const { view, clip, write } = await copied('=A3*3', 3, 2);
    await write((model, sheet) => void model.actions.deleteRows(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A6*3');
  });

  test('does so after a column before it', async () => {
    const { view, clip, write } = await copied('=A2*3', 2, 2);
    await write((model, sheet) => void model.actions.insertCols(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 4)).toBe('=C6*3');
  });

  test('does so when another copy was made since, as for a copy of another window', async () => {
    const { view, clip, write } = await copied('=A2*3', 2, 2);
    select(view, 1, 5);
    copy(view);
    await write((model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A6*3');
  });

  test('does so for a cut that was called off', async () => {
    const { view, clip, write } = await copied('=A2*3', 2, 2, cut);
    view.key('Escape');
    await write((model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A6*3');
  });

  test('takes the place the source had when it is gone', async () => {
    const { view, clip, write } = await copied('=A5', 2, 2);
    await write((model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    await write((model, sheet) => void model.actions.deleteRows(sheet, 3, 3));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A8');
  });

  test('goes by the numbers of a clipboard that says no ids', async () => {
    const { view, clip, write } = await copied('=A2*3', 2, 2);
    const own = ownOf(clip);
    delete own.paste;
    clip.setData(OWN_TYPE, JSON.stringify(own));
    await write((model, sheet) => void model.actions.insertRows(sheet, 1, 1));
    expect(await pastedAt(view, clip, 6, 2)).toBe('=A7*3');
  });
});
