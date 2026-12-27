// Two sheets can hold one name after two people named them at once. With the real text functions
// the screen shows them as "Plan" and "Plan (2)" wherever it names a sheet.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import * as Y from 'yjs';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { person } from '../../screen/__tests__/support/mount';
import { ALEX_ID, bar, cell, click, EngineWorker, key, nameBox, opened, root, settle, type, useSheetBrowser, write } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll, EngineWorker);
afterEach(() => resetDemo());

const tabs = () => within(root()).getAllByRole('tab');
const names = () => tabs().map((tab) => tab.firstChild?.textContent);

/** "Plan" and, after it, a sheet another person called "Plan" too, with 7 in its A1. */
const twice = () =>
  opened({
    fill: (model) => {
      model.actions.renameSheet(model.raw.order[0], 'Plan');
      model.actions.addSheet('Other');
      model.actions.setCells(model.raw.order[1], [[1, 1, 7]]);
    },
    before: (h) => {
      const sheets = h.room.doc.getMap<Y.Map<unknown>>('sheets');
      [...sheets.values()].find((sheet) => sheet.get('name') === 'Other')!.set('name', 'Plan');
    },
  });

function goTo(place: string): void {
  act(() => nameBox().focus());
  fireEvent.change(nameBox(), { target: { value: place } });
  fireEvent.keyDown(nameBox(), { key: 'Enter' });
}

describe('sheets that hold one name, with the real text functions', () => {
  it('are told apart on the tabs, in the name box, in a formula and in the unsent text', async () => {
    const doc = await twice();
    await waitFor(() => expect(names()).toEqual(['Plan', 'Plan (2)']), { timeout: 8000 });

    goTo("'Plan (2)'!A1");
    await settle(doc);
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(within(root()).getByRole('grid').getAttribute('aria-label')).toContain('Plan (2)');
    expect(cell(1, 1)).toBe('7');
    fireEvent.click(tabs()[0]);

    doc.h.room.holdAcks();
    write(3, 1, "='Plan (2)'!A1*2");
    await settle(doc);
    await waitFor(() => expect(cell(3, 1)).toBe('14'), { timeout: 8000 });
    click(3, 1);
    expect(bar().value).toBe("='Plan (2)'!A1*2");
    fireEvent.click(tabs()[1]);
    write(2, 2, 'Travel');
    await doc.advance(1_000);
    const kept = JSON.stringify(doc.tab.store.list(ALEX_ID));
    expect(kept).toContain("Plan!A3: ='Plan (2)'!A1*2");
    expect(kept).toContain('Plan (2)!B2: Travel');
    doc.h.room.releaseAcks();
  }, 30000);

  it('are written so while a reference is pointed at, and named so once one is deleted', async () => {
    const doc = await twice();
    await waitFor(() => expect(names()).toEqual(['Plan', 'Plan (2)']), { timeout: 8000 });
    click(2, 1);
    type('=');
    fireEvent.click(tabs()[1]);
    click(1, 1);
    expect(bar().value).toBe("='Plan (2)'!A1");
    key('Enter');
    await settle(doc);
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(cell(2, 1)).toBe('7'), { timeout: 8000 });

    fireEvent.click(tabs()[1]);
    const other = await person(doc.h, 'bo');
    act(() => void other.model().actions.deleteSheet(other.model().raw.order[1]));
    await settle(doc);
    expect(within(root()).getByText('“Plan (2)” was deleted. Now showing “Plan”.')).toBeTruthy();
  }, 30000);
});
