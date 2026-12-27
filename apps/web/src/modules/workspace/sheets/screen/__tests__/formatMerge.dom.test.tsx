import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mount, room, useGridSize, type Mounted } from './support/mount';
import { button, press, pressed, select, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

const merges = (view: Mounted) => view.serverModel((model) => [...model.view(model.raw.order[0]).merges]);

describe('merge', () => {
  test('merges at once when only the first cell holds something, and unmerges', async () => {
    const view = await mount(room((model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 'first']])));
    await select(view, 1, 1, { row: 2, col: 2 });
    expect(pressed(view, 'Merge cells')).toBe(false);
    await press(view, 'Merge cells');
    expect(view.queryByRole('dialog') === null).toBe(true);
    expect(merges(view)).toEqual([{ top: 1, left: 1, bottom: 2, right: 2 }]);
    expect(pressed(view, 'Merge cells')).toBe(true);
    expect(document.activeElement).toBe(view.input());
    await press(view, 'Merge cells');
    expect([merges(view), pressed(view, 'Merge cells')]).toEqual([[], false]);
    await undo(view);
    expect(merges(view).length).toBe(1);
  });

  test('has nothing to do on a single cell', async () => {
    const view = await mount();
    await select(view, 1, 1);
    expect(button(view, 'Merge cells').getAttribute('aria-disabled')).toBe('true');
    await press(view, 'Merge cells');
    expect(merges(view)).toEqual([]);
  });

  const two = () =>
    room((model) => void model.actions.setCells(model.raw.order[0], [[1, 1, 'first'], [2, 2, 'second']]));

  test('asks first when the only value is not in the first cell, because it would not show', async () => {
    const view = await mount(room((model) => void model.actions.setCells(model.raw.order[0], [[2, 2, 'second']])));
    await select(view, 1, 1, { row: 2, col: 2 });
    await press(view, 'Merge cells');
    expect(view.queryByRole('dialog', { name: 'Merge cells?' }) !== null).toBe(true);
    expect(merges(view)).toEqual([]);
  });

  test('asks first when more than one cell holds something, and can be left', async () => {
    const view = await mount(two());
    await select(view, 1, 1, { row: 2, col: 2 });
    await press(view, 'Merge cells');
    let dialog = within(await view.findByRole('dialog', { name: 'Merge cells?' }));
    expect(view.getByRole('dialog').textContent).toContain('show again when the cells are unmerged');
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await view.settle(120);
    expect([merges(view), document.activeElement === view.input()]).toEqual([[], true]);
    await press(view, 'Merge cells');
    dialog = within(await view.findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Merge' }));
    await view.settle(120);
    expect(merges(view).length).toBe(1);
    expect([view.stored(1, 1), view.queryByRole('dialog') === null, document.activeElement === view.input()]).toEqual(['first', true, true]);
    await press(view, 'Merge cells');
    expect(view.stored(2, 2)).toBe('second');
  });
});
