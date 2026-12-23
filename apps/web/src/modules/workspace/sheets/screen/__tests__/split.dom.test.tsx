// A large action is written in parts, and the document can be loaded anew before it ends.
import { act } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import * as Y from 'yjs';
import type { ActionResult } from '../../model/types';
import { Controller } from '../controller';
import { Workbook } from '../workbook';
import { FakeCalc } from './support/fakeCalc';
import { person, room } from './support/mount';
import { StandInText } from './support/standInText';

/** A split action under way on a document that was then loaded anew, where another one now runs. */
async function reloadedUnderIt() {
  const { h } = room();
  const me = await person(h, 'ada');
  const doc = me.session.getSnapshot().doc as Y.Doc;
  const controller = new Controller(me.session, new StandInText(), () => ({ year: 2026, month: 12, day: 23 }));
  const open = () => new Workbook(doc, new FakeCalc(), { editable: () => true });
  const start = () => {
    let end!: (result: ActionResult) => void;
    const opened: (string | undefined)[] = [];
    controller.run(() => new Promise<ActionResult>((resolve) => (end = resolve)), 'tabs', (sheet) => opened.push(sheet));
    return { opened, end: (result: ActionResult) => act(async () => end(result)) };
  };
  await act(async () => controller.attach(open()));
  const old = start();
  await act(async () => {
    controller.detach();
    controller.attach(open());
  });
  const next = start();
  return { controller, old, next };
}

describe('a split action that ends after a reload', () => {
  it('leaves the progress of the new action and opens nothing', async () => {
    const { controller, old, next } = await reloadedUnderIt();
    await old.end({ done: true, sheet: 'other' });

    expect(controller.progress).not.toBeNull();
    expect(old.opened).toEqual([]);
    expect(controller.notices).toEqual([]);
    await next.end({ done: true, sheet: 'mine' });
    expect(controller.progress).toBeNull();
    expect(next.opened).toEqual(['mine']);
  });

  it.each([
    [{ dropped: true }, 'The document changed, so the rest of the change was not written'],
    [{ readOnly: true }, 'You can no longer edit'],
    [{ refused: 'sheets' }, 'The workbook cannot have more sheets'],
  ] as const)('only tells the person what stopped it: %o', async (result, text) => {
    const { controller, old } = await reloadedUnderIt();
    await old.end(result);

    expect(controller.progress).not.toBeNull();
    expect(controller.callout).toBeNull();
    expect(controller.notices.map((notice) => notice.text)).toEqual([text]);
  });
});
