// The text functions while they load and after their load failed: no formula is shown with the ids
// it is stored with, and another try brings them.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { createSheetText, loadTextOutput } from '../../calc/sheetText';
import { writeToken } from '../../model/tokens';
import type { SheetModel } from '../../model/types';
import * as sheetText from '../sheetText';
import { bar, cell, click, EngineWorker, NoEngineWorker, opened, settle, useSheetBrowser, write } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll, EngineWorker);

// Held before any spy, which replaces this export too.
const real = createSheetText;
let made: { mockRestore(): void } | undefined;

afterEach(() => {
  made?.mockRestore();
  resetDemo();
});

const loadBy = (load: Parameters<typeof createSheetText>[0]) => {
  made = spyOn(sheetText, 'createSheetText').mockImplementation(() => real(load));
};

/** 41 in A1 and `=A1+1` under it. */
function fill(model: SheetModel): void {
  const sheet = model.raw.order[0];
  const view = model.view(sheet);
  const first = writeToken(null, {
    shape: 'cell',
    first: { row: { absolute: false, at: view.rowAt(1)! }, col: { absolute: false, at: view.colAt(1)! } },
  });
  model.actions.setCells(sheet, [
    [1, 1, 41],
    [2, 1, `=${first}+1`],
  ]);
}

const foot = () => within(screen.getByRole('group', { name: 'Status' }));
const barOfFormula = () => {
  click(2, 1);
  return bar().value;
};

describe('while the text functions load', () => {
  it('shows the value and no ids, and the formula once they are there', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    loadBy(() => gate.then(loadTextOutput));
    const doc = await opened({ fill });

    await waitFor(() => expect(cell(2, 1)).toBe('42'), { timeout: 8000 });
    expect(barOfFormula()).toBe('');
    act(() => release());
    await settle(doc);
    await waitFor(() => expect(barOfFormula()).toBe('=A1+1'), { timeout: 8000 });
  }, 20000);

  it('shows no ids in a cell when nothing calculates it either', async () => {
    const engine = globalThis.Worker;
    Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: NoEngineWorker });
    try {
      loadBy(() => new Promise(() => {}));
      await opened({ fill });
      await waitFor(() => expect(cell(2, 1)).toBe('=A1+1'), { timeout: 8000 });
      expect(barOfFormula()).toBe('');
    } finally {
      Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: engine });
    }
  }, 20000);
});

describe('after the load of the text functions failed', () => {
  it('says so, and another try brings the formulas', async () => {
    let fails = true;
    loadBy(() => (fails ? Promise.reject(new Error('offline')) : loadTextOutput()));
    const doc = await opened({ fill });
    await waitFor(() => expect(foot().getByText('Formulas cannot be edited now')).toBeTruthy(), { timeout: 8000 });
    expect(barOfFormula()).toBe('');

    fails = false;
    fireEvent.click(foot().getByRole('button', { name: 'Try formulas again' }));
    await waitFor(() => expect(barOfFormula()).toBe('=A1+1'), { timeout: 8000 });
    expect(foot().queryByText('Formulas cannot be edited now') === null).toBe(true);
    expect(foot().queryByText('Formulas are not calculated') === null).toBe(true);
    write(3, 1, '=A2*2');
    await settle(doc);
    await waitFor(() => expect(cell(3, 1)).toBe('84'), { timeout: 8000 });
  }, 20000);
});
