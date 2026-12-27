// Borders on more cells than the model writes at once: one refusal among writes that wait in a row.
import { act } from '@testing-library/react';
import { expect, test } from 'bun:test';
import * as Y from 'yjs';
import { MAX_STYLES } from '../../model/limits';
import { Controller } from '../controller';
import { applyBorders } from '../format/formatCommands';
import { partDone, REFUSAL_TEXT } from '../refusalText';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

/** Rows enough for the model to let the page draw between the parts. */
const AREA = { top: 2, left: 1, bottom: 401, right: 20 };

async function editor(freeStyles: number) {
  const { h } = room();
  h.room.doc.transact(() => {
    const styles = h.room.doc.getMap('styles');
    for (let i = 0; i < MAX_STYLES - freeStyles; i += 1) styles.set(`full${i}`, { numFmt: `0 "${i}"` });
  });
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const waiting: (() => void)[] = [];
  const workbook = new Workbook(doc, new FakeCalc(), {
    editable: () => controller.mayWrite(doc),
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  controller.attach(workbook);
  const first = { row: AREA.top, col: AREA.left };
  controller.select({ active: first, anchor: first, area: AREA, whole: null });
  const release = () =>
    act(async () => {
      for (let quiet = 0; quiet < 20; quiet += 1) {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          next();
          quiet = 0;
          await Promise.resolve();
        }
        await Promise.resolve();
      }
    });
  const border = (row: number, col: number) => workbook.model.view(controller.sheetId).styleAt(row, col)?.border;
  return { controller, release, border, waits: () => waiting.length > 0 };
}

const thin = { style: 'thin' as const };

test('lines between many rows are one step to undo', async () => {
  const { controller, release, border, waits } = await editor(100);
  await act(async () => applyBorders(controller, 'horizontal', thin));
  expect(waits()).toBe(true);
  await release();
  expect([border(2, 1), border(3, 1), border(401, 20)]).toEqual([{ bottom: thin }, { top: thin, bottom: thin }, { top: thin }]);
  expect(controller.notices).toEqual([]);

  await act(async () => controller.undo());
  await release();
  expect([border(2, 1), border(3, 1), border(401, 20)]).toEqual([undefined, undefined, undefined]);
});

test('lines that fit only in part say so once all writes have ended, and Undo takes them back', async () => {
  const { controller, release, border } = await editor(1);
  await act(async () => applyBorders(controller, 'horizontal', thin));
  expect(controller.notices).toEqual([]);
  await release();
  expect(border(2, 1)).toEqual({ bottom: thin });
  expect(controller.notices.map((notice) => notice.text)).toEqual([partDone(REFUSAL_TEXT.styles)]);
  expect(controller.offersUndo(controller.notices[0])).toBe(true);

  await act(async () => controller.undoPart(controller.notices[0].id));
  await release();
  expect([border(2, 1), border(3, 1), border(400, 20)]).toEqual([undefined, undefined, undefined]);
  expect(controller.notices).toEqual([]);
});
