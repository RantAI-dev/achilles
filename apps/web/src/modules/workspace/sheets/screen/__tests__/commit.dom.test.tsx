// What becomes of a write that the model only promises, as it does behind another action.
import { act } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import type { ActionResult, SheetActions } from '../../model/types';
import { Controller } from '../controller';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

async function editor() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const workbook = new Workbook(doc, new FakeCalc(), { editable: () => true });
  controller.attach(workbook);
  /** Lets `name` answer later, with `result` in place of what it did. */
  const promising = (name: 'setCells' | 'setStyle', result?: ActionResult) => {
    const actions = workbook.model.actions as SheetActions;
    const real = actions[name].bind(actions) as (...args: unknown[]) => ActionResult;
    Object.assign(actions, { [name]: (...args: unknown[]) => Promise.resolve(result ?? real(...args)) });
  };
  const commit = async (typed: string) => {
    let closed = false;
    await act(async () => {
      controller.editing.start({ row: 1, col: 1 }, typed);
      closed = controller.editing.commit();
    });
    return closed;
  };
  return { controller, workbook, promising, commit };
}

describe('a write that is promised', () => {
  it.each([
    ['refused', { refused: 'cells' }, 'the workbook is full, so no more cells can be filled'],
    ['barred', { readOnly: true }, 'you can no longer edit'],
    ['dropped', { dropped: true }, 'the document changed, so the rest of the change was not written'],
  ] as const)('gives the text back when it is %s', async (_how, result, reason) => {
    const { controller, promising, commit } = await editor();
    promising('setCells', result);

    expect(await commit('typed')).toBe(true);
    expect(controller.editing.edit).toBeNull();
    expect(controller.notices.map(({ text, copy }) => [text, copy])).toEqual([[`Your edit was not saved: ${reason}.`, 'typed']]);
  });

  it('says nothing when it is done', async () => {
    const { controller, workbook, promising, commit } = await editor();
    promising('setCells');
    await commit('typed');

    expect(controller.notices).toEqual([]);
    expect(workbook.model.view('s1').cellAt(1, 1)).toBe('typed');
  });

  it('writes the value too when the format of it is promised', async () => {
    const { controller, workbook, promising, commit } = await editor();
    promising('setStyle');
    await commit('50%');

    expect(workbook.model.view('s1').cellAt(1, 1)).toBe(0.5);
    expect(workbook.model.view('s1').styleAt(1, 1)?.numFmt).toContain('%');
    expect(controller.notices).toEqual([]);
  });
});
