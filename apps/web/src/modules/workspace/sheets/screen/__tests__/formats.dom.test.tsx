// A value and the number format it brought are undone as the model undoes one step.
import { act } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import { parseInput } from '../../calc/parseInput';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import type { SheetModel } from '../../model/types';
import { mount, person, room, useGridSize } from './support/mount';

useGridSize(beforeAll, afterAll);

const today = { year: 2026, month: 12, day: 23 };
const A2 = { top: 2, left: 1, bottom: 2, right: 1 };
const read = (model: SheetModel) => {
  const view = model.view('s1');
  return [view.cellAt(1, 1), view.cellAt(2, 1), view.styleAt(2, 1)?.numFmt];
};

/** What the other person writes over the second cell. */
function overwrite(model: SheetModel): void {
  model.actions.setCells('s1', [[2, 1, 9]]);
  model.actions.setStyle('s1', A2, { numFmt: '0.00' });
}

/** The same story told to two models and no screen. */
function modelAlone() {
  const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
  for (const doc of [mine, theirs]) Y.applyUpdate(doc, SHEET_SEED);
  const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
  const me = createSheetModel(mine, { editable: () => true });
  const parsed = parseInput('50%', { today });
  if (parsed.kind !== 'value') throw new Error('50% is a value');
  me.oneStep().setCells('s1', [[1, 1, 1]]);
  const step = me.oneStep();
  step.setCells('s1', [[2, 1, 0.5]]);
  step.setStyle('s1', A2, { numFmt: parsed.numFmt });
  send(mine, theirs);
  overwrite(createSheetModel(theirs, { editable: () => true }));
  send(theirs, mine);
  me.undo();
  const undone = read(me);
  me.redo();
  return { undone, redone: read(me) };
}

describe('undo after another wrote over a value and its format', () => {
  it('does in the editor exactly what it does in the model alone', async () => {
    const sheet = await mount(room());
    sheet.type('1');
    sheet.key('Enter');
    await sheet.settle();
    sheet.type('50%');
    sheet.key('Enter');
    await sheet.settle();
    const bea = await person(sheet.h, 'bea');
    act(() => overwrite(bea.model()));
    await sheet.settle(180);
    const step = async (key: string) => {
      sheet.key(key, { ctrlKey: true });
      await sheet.settle();
      return sheet.serverModel(read);
    };

    const alone = modelAlone();
    expect(await step('z')).toEqual(alone.undone);
    expect(await step('y')).toEqual(alone.redone);
  });
});
