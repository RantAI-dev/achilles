// The toolbar button and the key that put a filter on a sheet and take it away.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fireEvent, screen } from '@testing-library/react';
import { mount, room, useGridSize, type Mounted, type Room } from '../../screen/__tests__/support/mount';
import { surface } from '../../screen/__tests__/support/others';
import { colHeader, said } from '../../screen/__tests__/support/sortScreen';
import { AREA, filtering, people } from './support/people';

useGridSize(beforeAll, afterAll);

const button = () => screen.queryByRole('button', { name: 'Filter' });
const press = () => fireEvent.click(button()!);
const shortcut = (view: Mounted) => view.key('L', { code: 'KeyL', ctrlKey: true, shiftKey: true });
const stored = (view: Mounted) => view.serverModel((model) => model.view(model.raw.order[0]).filter()?.area ?? null);
const openEnded = (view: Mounted) => view.serverModel((model) => model.raw.sheets.get(model.raw.order[0])!.filter!.bottom === undefined);

async function open(given: Room = people()): Promise<Mounted> {
  const view = await mount(given, { filters: true });
  await view.settle(180);
  return view;
}

const drag = (view: Mounted, from: [number, number], to: [number, number]) => {
  view.click(...from);
  view.click(...to, { shiftKey: true });
};

describe('the filter toggle', () => {
  test('is not there, and the key does nothing, where the server does not know filters', async () => {
    const view = await mount(people());
    expect(button() === null).toBe(true);
    shortcut(view);
    await view.settle();
    expect(stored(view)).toBe(null);
  });

  test('is not there for someone who may only read', async () => {
    const given = people();
    given.h.room.setRole('ada', 'viewer');
    const view = await open(given);
    expect(button() === null).toBe(true);
    shortcut(view);
    await view.settle();
    expect(stored(view)).toBe(null);
  });

  test('puts an open filter around the cells the active one is among, and takes it away again', async () => {
    const view = await open();
    view.click(3, 2);
    expect(button()!.getAttribute('aria-pressed')).toBe('false');
    press();
    await view.settle();
    expect(stored(view)).toMatchObject({ top: 1, left: 1, right: 3 });
    expect(openEnded(view)).toBe(true);
    expect(button()!.getAttribute('aria-pressed')).toBe('true');
    view.click(1, 2);
    expect(view.container.querySelector('[role="gridcell"][aria-selected="true"]')!.getAttribute('aria-label')).toContain('filter button');
    press();
    await view.settle();
    expect(stored(view)).toBe(null);
  });

  test('stops at the empty row and column around those cells', async () => {
    const view = await open(people((model, sheet) => void model.actions.setCells(sheet, [[8, 1, 'note'], [1, 5, 'aside']])));
    press();
    await view.settle();
    expect(view.serverModel((model) => model.view(model.raw.order[0]).filter()!.area)).toMatchObject({ top: 1, left: 1, right: 3 });
  });

  test('takes several selected rows as the header and its rows', async () => {
    const view = await open();
    drag(view, [2, 1], [4, 2]);
    press();
    await view.settle();
    expect(stored(view)).toEqual({ top: 2, left: 1, bottom: 4, right: 2 });
    expect(openEnded(view)).toBe(false);
  });

  test('takes selected columns down to the last used row, open below', async () => {
    const view = await open();
    fireEvent.pointerDown(surface(view), { ...colHeader(2), button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(surface(view), { ...colHeader(2), button: 0, pointerId: 1, pointerType: 'mouse' });
    press();
    await view.settle();
    expect(stored(view)).toMatchObject({ top: 1, left: 2, right: 2 });
    expect(openEnded(view)).toBe(true);
  });

  test('says so where there is nothing to filter', async () => {
    const view = await open(room());
    view.click(4, 4);
    press();
    await view.settle();
    expect(said(view)).toContain('There is nothing to filter');
    expect(stored(view)).toBe(null);
  });

  test('is Ctrl+Shift+L, or the command key with it', async () => {
    const view = await open();
    shortcut(view);
    await view.settle();
    expect(stored(view)).not.toBe(null);
    view.key('L', { code: 'KeyL', metaKey: true, shiftKey: true });
    await view.settle();
    expect(stored(view)).toBe(null);
  });

  test('takes a filter away that somebody else put there', async () => {
    const view = await open(people(filtering([], AREA)));
    expect(button()!.getAttribute('aria-pressed')).toBe('true');
    press();
    await view.settle();
    expect(stored(view)).toBe(null);
  });
});

