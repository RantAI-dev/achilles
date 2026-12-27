/** An editor without a screen, whose large actions wait until they are released, with a second person. */
import { act } from '@testing-library/react';
import * as Y from 'yjs';
import { createSheetModel } from '../../model/sheetModel';
import type { Area, SheetModel } from '../../model/types';
import { Controller } from '../../screen/controller';
import { Workbook } from '../../screen/workbook';
import { FakeCalc } from '../../screen/__tests__/support/fakeCalc';
import { person, room } from '../../screen/__tests__/support/mount';
import { StandInText } from '../../screen/__tests__/support/standInText';
import { createSheetClipboard } from '../sheetClipboard';
import { data, type Fill } from './support';

const event = (clip: DataTransfer) => ({ clipboardData: clip, preventDefault: () => {} }) as unknown as ClipboardEvent;

/** An area from its first cell to its last. */
export const at = (top: number, left: number, bottom = top, right = left): Area => ({ top, left, bottom, right });

export async function headless(fill?: Fill) {
  const { h } = room(fill && ((model) => fill(model, model.raw.order[0])));
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const waiting: (() => void)[] = [];
  const calc = new FakeCalc();
  let allowed = true;
  const workbook = new Workbook(doc, calc, {
    editable: () => allowed && controller.mayWrite(doc),
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  controller.attach(workbook);
  const sheet = controller.sheetId;
  /** Another person, whose writes this editor sees as theirs. */
  const grace: SheetModel = createSheetModel(doc, { editable: () => true });
  const clipboard = createSheetClipboard();
  clipboard.open!(controller);

  const select = (area: Area) => {
    const active = { row: area.top, col: area.left };
    controller.place({ active, anchor: active, area, whole: null });
  };
  const take = (kind: 'copy' | 'cut', area: Area) => {
    select(area);
    const clip = data();
    act(() => clipboard[kind](event(clip)));
    return clip;
  };
  const paste = async (clip: DataTransfer, row: number, col: number) => {
    select(at(row, col));
    await act(async () => clipboard.paste(event(clip)));
  };
  /** Lets one waiting part of a large action go on. */
  const step = () =>
    act(async () => {
      waiting.shift()?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  const release = async () => {
    for (let n = 0; n < 500; n += 1) {
      await step();
      if (!controller.progress && !waiting.length) return;
    }
  };
  const view = () => workbook.model.view(sheet);
  /** The stored entry of a cell, also of one that a merge hides. */
  const stored = (row: number, col: number) => workbook.model.raw.sheets.get(sheet)!.cells.get(`${view().rowAt(row)}:${view().colAt(col)}`);
  const stop = () => void (allowed = false);
  const goOn = () => void (allowed = true);
  const texts = () => controller.notices.map((notice) => notice.text);
  return { h, controller, workbook, calc, clipboard, sheet, grace, waiting, select, take, paste, step, release, view, stored, stop, goOn, texts };
}

export type Headless = Awaited<ReturnType<typeof headless>>;
