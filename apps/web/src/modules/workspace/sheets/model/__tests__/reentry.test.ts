import { describe, expect, spyOn, test } from 'bun:test';
import type { ActionReturn, SheetModel } from '../types';
import { done, open, seededDoc } from './helpers';

/** Takes two transactions, and returns when the call does. */
const paste = (model: SheetModel, rows = 500) =>
  model.actions.setCells('s1', Array.from({ length: rows }, (_, i) => [i + 1, 1, i] as [number, number, number]));

/** Runs `act` once, when the listeners are first told of a change. */
function once(model: SheetModel, act: () => void): void {
  let ran = false;
  model.subscribe(() => {
    if (ran) return;
    ran = true;
    act();
  });
}

const cells = (model: SheetModel) => model.raw.sheets.get('s1')?.cells.size;

describe('a call from a listener during an action', () => {
  test('waits its turn, and each action stays one step of undo', async () => {
    for (const rows of [500, 4_500]) {
      const { model } = open({}, seededDoc());
      // The seed has 1,000 rows, so a large paste takes more columns.
      const large = () =>
        model.actions.setCells('s1', Array.from({ length: rows }, (_, i) => [(i % 1_000) + 1, Math.floor(i / 1_000) + 1, i] as [number, number, number]));
      let nested: ActionReturn | undefined;
      once(model, () => (nested = model.actions.setCells('s1', [[1, 9, 'from a listener']])));
      const first = large();
      await done(first);
      expect(nested).toBeInstanceOf(Promise);
      await done(nested as ActionReturn);
      expect(cells(model)).toBe(rows + 1);
      await done(model.undo());
      expect(cells(model)).toBe(rows);
      await done(model.undo());
      expect([cells(model), model.canUndo]).toEqual([0, false]);
    }
  });

  test('undo waits too, and takes back the whole action', async () => {
    const { model } = open({}, seededDoc());
    let undone: ActionReturn | undefined;
    once(model, () => (undone = model.undo()));
    await done(paste(model));
    expect(undone).toBeInstanceOf(Promise);
    await done(undone as ActionReturn);
    expect([cells(model), model.canUndo, model.canRedo]).toEqual([0, false, true]);
    once(model, () => {});
    let redone: ActionReturn | undefined;
    once(model, () => (redone = model.redo()));
    await done(model.redo());
    await done(redone as ActionReturn);
    expect(cells(model)).toBe(500);
  });

  test('destroy ends the run with dropped', () => {
    const { model } = open({}, seededDoc());
    once(model, () => model.destroy());
    expect(paste(model)).toEqual({ dropped: true });
    expect(cells(model)).toBeLessThan(500);
  });
});

describe('a small action of several transactions', () => {
  test('writes no more once the page may not edit', () => {
    let editable = true;
    const { doc, model } = open({ editable: () => editable }, seededDoc());
    let updates = 0;
    once(model, () => {
      editable = false;
      doc.on('update', () => (updates += 1));
    });
    expect(paste(model)).toEqual({ dropped: true });
    expect(updates).toBe(0);
    expect(cells(model)).toBeLessThan(500);
  });
});

describe('a listener that throws', () => {
  test('stops neither the action, the others nor what follows', async () => {
    const later: (() => void)[] = [];
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => (later.push(run), 0)) as unknown as typeof setTimeout);
    try {
      const { model } = open({}, seededDoc());
      let told = 0;
      model.subscribe(() => {
        throw new Error('a broken listener');
      });
      model.subscribe(() => (told += 1));
      expect(paste(model)).toEqual({ done: true });
      expect(told).toBe(2);
      expect(model.actions.setCells('s1', [[1, 2, 'next']])).toEqual({ done: true });
      expect(told).toBe(3);
      // Reported, not swallowed.
      expect(later).toHaveLength(3);
      expect(later[0]).toThrow('a broken listener');
    } finally {
      timer.mockRestore();
    }
  });
});
