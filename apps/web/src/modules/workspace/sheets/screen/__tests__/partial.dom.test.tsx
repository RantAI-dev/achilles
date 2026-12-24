// An action that stops half-way: what the person is told and what they can take back.
import { act, fireEvent, render, within } from '@testing-library/react';
import { describe, expect, it, mock } from 'bun:test';
import * as Y from 'yjs';
import type { ActionResult, Refusal } from '../../model/types';
import { Controller } from '../controller';
import { Notices } from '../Notices';
import { REFUSAL_TEXT } from '../refusalText';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

/** Enough cells for the model to write them in parts, with the page drawing between. */
const MANY = Array.from({ length: 6_000 }, (_, i) => [101 + Math.floor(i / 20), (i % 20) + 1, i] as const);

async function editor() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const waiting: (() => void)[] = [];
  const workbook = new Workbook(doc, new FakeCalc(), {
    editable: () => controller.mayWrite(doc),
    pause: () => new Promise<void>((resolve) => waiting.push(resolve)),
  });
  controller.attach(workbook);
  const sheet = controller.sheetId;
  const cell = (row: number) => workbook.model.view(sheet).cellAt(row, 1);
  const write = (row: number, value: string) => act(async () => controller.run(() => workbook.model.actions.setCells(sheet, [[row, 1, value]]), 'cell'));
  /** An action that writes A1 and is then dropped, as one the model stops after its first part. */
  const half = (reason?: Refusal) =>
    act(async () =>
      controller.run((): ActionResult => {
        workbook.model.actions.setCells(sheet, [[1, 1, 'part']]);
        return reason ? { dropped: true, reason } : { dropped: true };
      }, 'cell'),
    );
  const large = () => act(async () => controller.run(() => workbook.model.actions.setCells(sheet, MANY), 'cell'));
  const release = () =>
    act(async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        next();
        await Promise.resolve();
      }
    });
  const view = render(<Notices controller={controller} />);
  const notices = () => {
    view.rerender(<Notices controller={controller} />);
    return controller.notices.map((notice) => notice.text);
  };
  const undoButton = () => {
    notices();
    return within(view.container).queryByRole('button', { name: 'Undo' }) as HTMLButtonElement | null;
  };
  return { controller, workbook, cell, write, half, large, release, notices, undoButton };
}

const FULL = `Only a part was done: ${REFUSAL_TEXT.cells.toLowerCase()}.`;

describe('an action that stops half-way', () => {
  it('says why, and takes back only its own part', async () => {
    const { controller, cell, write, half, notices, undoButton } = await editor();
    await write(5, 'earlier');
    await half('cells');
    expect(notices()).toEqual([FULL]);
    const button = undoButton()!;

    await act(async () => void fireEvent.click(button));
    expect([cell(1), cell(5)]).toEqual([undefined, 'earlier']);
    expect(controller.notices).toEqual([]);
  });

  it.each([
    ['gives the grid the focus of the button that goes away', true, 1],
    ['leaves the focus where something else has it', false, 0],
  ])('%s, with Undo', async (_what, onButton, taken) => {
    const { controller, half, undoButton } = await editor();
    const focus = mock();
    controller.grid = { focus, reveal: () => {}, rectOf: () => null };
    await half('cells');
    const button = undoButton()!;
    const field = document.body.appendChild(document.createElement('input'));
    try {
      (onButton ? button : field).focus();
      await act(async () => void fireEvent.click(button));
      expect(controller.notices).toEqual([]);
      expect(focus.mock.calls.length).toBe(taken);
      // A screen that renders after the notice has gone must not be asked to take it later.
      expect(controller.after.focusGrid).toBeUndefined();
    } finally {
      field.remove();
    }
  });

  it.each(['another action', 'an undo', 'a commit'] as const)('offers no Undo after %s', async (what) => {
    const { controller, write, half, notices, undoButton } = await editor();
    await write(5, 'earlier');
    await half('cells');
    expect(undoButton() === null).toBe(false);

    if (what === 'another action') await write(7, 'later');
    else if (what === 'an undo') await act(async () => controller.undo());
    else {
      await act(async () => {
        controller.editing.start({ row: 7, col: 1 }, 'later');
        controller.editing.commit();
      });
    }
    expect(undoButton() === null).toBe(true);
    expect(notices()).toEqual([FULL]);
  });

  it('holds Undo back while a cell is edited', async () => {
    const { controller, half, undoButton } = await editor();
    await half('cells');
    await act(async () => controller.editing.start({ row: 7, col: 1 }, 'typing'));

    expect(undoButton()!.disabled).toBe(true);
  });

  it('offers no Undo when nothing of the action was written', async () => {
    const { controller, write, notices, undoButton } = await editor();
    await write(5, 'earlier');
    await act(async () => controller.run(() => ({ dropped: true, reason: 'cells' }), 'cell'));

    expect(notices()).toEqual([FULL]);
    expect(undoButton() === null).toBe(true);
  });

  it('offers Undo again once the person may edit again', async () => {
    const { controller, cell, large, release, notices, undoButton } = await editor();
    await large();
    expect(cell(101)).toBe(0);
    controller.phone = true;
    await release();
    expect(notices()).toEqual(['Only a part was done: you can no longer edit.']);
    expect(undoButton() === null).toBe(true);

    controller.phone = false;
    const button = undoButton()!;
    await act(async () => void fireEvent.click(button));
    await release();
    expect(cell(101)).toBeUndefined();
  });

  it('names no reason when the document went away', async () => {
    const { controller, workbook, large, release, notices, undoButton } = await editor();
    await large();
    await act(async () => {
      controller.detach();
      workbook.destroy();
    });
    await release();

    expect(notices()).toEqual(['Only a part was done.']);
    expect(undoButton() === null).toBe(true);
  });

  it('offers no Undo for an undo that stopped half-way', async () => {
    const { controller, workbook, write, notices, undoButton } = await editor();
    await write(5, 'earlier');
    await write(6, 'later');
    const undo = workbook.model.undo.bind(workbook.model);
    workbook.model.undo = () => {
      void undo();
      return { dropped: true };
    };
    await act(async () => controller.undo());

    expect(notices()).toEqual(['Only a part was done.']);
    expect(undoButton() === null).toBe(true);
  });

  it.each([
    ['undo', 'This step could not be undone.'],
    ['redo', 'This step could not be redone.'],
  ] as const)('says that a step could not be taken when %s fails before it wrote', async (which, text) => {
    const { controller, workbook, cell, write, notices, undoButton } = await editor();
    await write(5, 'earlier');
    workbook.model[which] = () => {
      throw new TypeError('collected');
    };
    await act(async () => controller[which]());

    expect(notices()).toEqual([text]);
    expect([undoButton() === null, controller.progress, cell(5)]).toEqual([true, null, 'earlier']);
  });

  it('treats a promise that is rejected like a dropped action', async () => {
    const { controller, notices } = await editor();
    await act(async () => controller.run(() => Promise.reject(new Error('lost')), 'cell'));

    expect(controller.progress).toBeNull();
    expect(notices()).toEqual(['Only a part was done.']);
  });

  it('takes nothing more back when Undo is asked for a second time', async () => {
    const { controller, cell, write, half } = await editor();
    await write(5, 'earlier');
    await half('cells');
    const { id } = controller.notices[0];

    await act(async () => controller.undoPart(id));
    await act(async () => controller.undoPart(id));
    expect([cell(1), cell(5)]).toEqual([undefined, 'earlier']);
  });

  it('keeps a later action when an Undo that is offered no more is asked for', async () => {
    const { controller, cell, write, half, notices } = await editor();
    await half('cells');
    await write(7, 'later');

    await act(async () => controller.undoPart(controller.notices[0].id));
    expect([cell(1), cell(7)]).toEqual(['part', 'later']);
    expect(notices()).toEqual([FULL]);
  });

  it('says so when an action fails after it wrote something, and offers to take that back', async () => {
    const { controller, workbook, cell, undoButton, notices } = await editor();
    const failing = () => {
      workbook.model.actions.setCells(controller.sheetId, [[1, 1, 'part']]);
      throw new Error('lost');
    };
    await act(async () => controller.run(failing, 'cell'));
    expect(notices()).toEqual(['Only a part was done.']);

    const button = undoButton()!;
    await act(async () => void fireEvent.click(button));
    expect(cell(1)).toBeUndefined();
  });
});
