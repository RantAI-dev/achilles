// An action that stops half-way: what the person is told and what they can take back.
import { act } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import { Controller } from '../controller';
import { REFUSAL_TEXT } from '../refusalText';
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
  return { controller, workbook };
}

describe('an action that was dropped for a reason', () => {
  it('is told in the words of the reason', async () => {
    const { controller } = await editor();
    await act(async () => controller.run(() => ({ dropped: true, reason: 'cells' }), 'cell'));

    expect(controller.notices.map((notice) => notice.text)).toEqual([REFUSAL_TEXT.cells]);
  });
});
