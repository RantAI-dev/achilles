// What becomes of a write that the model only promises, as it does behind another action.
import { act } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import { createSheetModel } from '../../model/sheetModel';
import type { ActionResult, ActionReturn, SheetActions } from '../../model/types';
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
  /** Puts `answer` in the place of `name`, on the actions that are one step. */
  const answering = (name: 'setCells' | 'setStyle', answer: (real: () => ActionReturn) => ActionReturn) => {
    const oneStep = workbook.model.oneStep.bind(workbook.model);
    workbook.model.oneStep = () => {
      const actions = oneStep();
      const real = actions[name].bind(actions) as (...args: unknown[]) => ActionReturn;
      return { ...actions, [name]: (...args: unknown[]) => answer(() => real(...args)) } as SheetActions;
    };
  };
  /** Lets `name` answer later, with `result` in place of what it did. */
  const promising = (name: 'setCells' | 'setStyle', result?: ActionResult) =>
    answering(name, (real) => Promise.resolve(result ?? real()));
  const commit = async (typed: string) => {
    let closed = false;
    await act(async () => {
      controller.editing.start({ row: 1, col: 1 }, typed);
      closed = controller.editing.commit();
    });
    return closed;
  };
  return { controller, workbook, answering, promising, commit };
}

describe('a write that is promised', () => {
  it.each([
    ['refused', { refused: 'cells' }, 'the workbook is full, so no more cells can be filled'],
    ['barred', { readOnly: true }, 'you can no longer edit'],
    ['dropped', { dropped: true }, 'the document changed, so the rest of the change was not written'],
    ['dropped for a reason', { dropped: true, reason: 'cells' }, 'the workbook is full, so no more cells can be filled'],
  ] as const)('gives the text back when it is %s', async (_how, result, reason) => {
    const { controller, promising, commit } = await editor();
    promising('setCells', result);

    expect(await commit('typed')).toBe(true);
    expect(controller.editing.edit).toBeNull();
    expect(controller.notices.map(({ text, copy }) => [text, copy])).toEqual([[`Your edit was not saved: ${reason}.`, 'typed']]);
  });

  // A promise that fails must not be left unheard, which would fail this run.
  it('gives the text back when its promise is rejected', async () => {
    const { controller, answering, commit } = await editor();
    answering('setCells', () => Promise.reject(new Error('lost')));

    expect(await commit('typed')).toBe(true);
    expect(controller.notices.map(({ text, copy }) => [text, copy])).toEqual([
      ['Your edit was not saved: the document changed, so the rest of the change was not written.', 'typed'],
    ]);
  });

  it('says that the format was not applied when its promise is rejected', async () => {
    const { controller, workbook, answering, commit } = await editor();
    answering('setStyle', () => Promise.reject(new Error('lost')));
    await commit('50%');

    expect(workbook.model.view('s1').cellAt(1, 1)).toBe(0.5);
    expect(controller.notices.map((notice) => notice.text)).toEqual([
      'The number format was not applied: the document changed, so the rest of the change was not written.',
    ]);
  });

  it('says nothing when it is done', async () => {
    const { controller, workbook, promising, commit } = await editor();
    promising('setCells');
    await commit('typed');

    expect(controller.notices).toEqual([]);
    expect(workbook.model.view('s1').cellAt(1, 1)).toBe('typed');
  });

  it.each(['setCells', 'setStyle'] as const)('writes value and format when %s is promised', async (name) => {
    const { controller, workbook, promising, commit } = await editor();
    promising(name);
    await commit('50%');

    expect(workbook.model.view('s1').cellAt(1, 1)).toBe(0.5);
    expect(workbook.model.view('s1').styleAt(1, 1)?.numFmt).toContain('%');
    expect(controller.notices).toEqual([]);
  });
});

describe('a value that brings its format', () => {
  const cell = (workbook: Workbook) => [workbook.model.view('s1').cellAt(1, 1), workbook.model.view('s1').styleAt(1, 1)?.numFmt];

  it('leaves the old format when the value is refused, and is one step after a retry', async () => {
    const { controller, workbook, answering, commit } = await editor();
    let refuse = true;
    answering('setCells', (real) => (refuse ? { refused: 'cells' } : real()));

    expect(await commit('50%')).toBe(false);
    expect(controller.editing.edit?.problem).toBe('The workbook is full, so no more cells can be filled');
    expect(cell(workbook)).toEqual([undefined, undefined]);
    expect(workbook.model.canUndo).toBe(false);

    refuse = false;
    await act(async () => void controller.editing.commit());
    expect(cell(workbook)).toEqual([0.5, expect.stringContaining('%')]);
    await act(async () => controller.undo());
    expect(cell(workbook)).toEqual([undefined, undefined]);
    expect(workbook.model.canUndo).toBe(false);
  });

  it('keeps a value whose format is refused, and says so', async () => {
    const { controller, workbook, answering, commit } = await editor();
    answering('setStyle', () => ({ refused: 'styles' }));

    expect(await commit('50%')).toBe(true);
    expect(cell(workbook)).toEqual([0.5, undefined]);
    expect(controller.notices.map((notice) => notice.text)).toEqual(['The number format was not applied: this workbook cannot hold more different styles.']);
  });
});

/** An editor whose model is held by a large write until `release` is called. */
async function behindALargeWrite() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const pauses: (() => void)[] = [];
  const options = { editable: () => true, pause: () => new Promise<void>((resolve) => void pauses.push(resolve)) };
  const workbook = new Workbook(doc, new FakeCalc(), options);
  controller.attach(workbook);
  const many = Array.from({ length: 6000 }, (_, i) => [101 + (i % 600), 1 + Math.floor(i / 600), 1] as const);
  void workbook.model.actions.setCells('s1', many);
  const others = createSheetModel(doc, { editable: () => true });
  const release = async () => {
    while (pauses.length > 0) await act(async () => pauses.shift()!());
  };
  return { controller, workbook, others, release, pauses };
}

// The model turns numbers into ids when it is called, not when its turn comes: this holds that.
describe('a value and its format that wait behind another action', () => {
  const at = (workbook: Workbook, row: number) => [workbook.model.view('s1').cellAt(row, 1), workbook.model.view('s1').styleAt(row, 1)?.numFmt];

  it('both reach the cell that was edited, where it stands by then', async () => {
    const { controller, workbook, others, release, pauses } = await behindALargeWrite();
    expect(pauses.length).toBeGreaterThan(0);
    await act(async () => {
      controller.editing.start({ row: 1, col: 1 }, '50%');
      controller.editing.commit();
    });
    await act(async () => void others.actions.insertRows('s1', 1, 1));
    await release();

    expect(at(workbook, 2)).toEqual([0.5, expect.stringContaining('%')]);
    expect(at(workbook, 1)).toEqual([undefined, undefined]);
    expect(controller.notices).toEqual([]);
  });

  it.each([
    ['row', 'deleteRows'],
    ['column', 'deleteCols'],
  ] as const)('come back to copy when another person deleted their %s', async (line, remove) => {
    const { controller, others, release, pauses } = await behindALargeWrite();
    expect(pauses.length).toBeGreaterThan(0);
    await act(async () => {
      controller.editing.start({ row: 1, col: 1 }, '50%');
      controller.editing.commit();
    });
    await act(async () => void others.actions[remove]('s1', 1, 1));
    await release();

    expect(controller.notices.map(({ text, copy }) => [text, copy])).toEqual([[`Your edit was not saved: its ${line} was deleted.`, '50%']]);
  });

  it('say nothing when what waited only cleared the cell that was deleted', async () => {
    const { controller, workbook, others, release } = await behindALargeWrite();
    await act(async () => {
      controller.editing.start({ row: 1, col: 1 }, '');
      controller.editing.edit!.opened = 'held';
      controller.editing.commit();
    });
    await act(async () => void others.actions.deleteRows('s1', 1, 1));
    await release();

    expect(workbook.model.view('s1').cellAt(1, 1)).toBeUndefined();
    expect(controller.notices).toEqual([]);
  });
});
