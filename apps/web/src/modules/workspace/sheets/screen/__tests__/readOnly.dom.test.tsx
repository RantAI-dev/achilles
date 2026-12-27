import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { mount, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

const filled = () =>
  room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(sheet, [[1, 1, 'kept']]);
    model.actions.hideRows(sheet, 5, 5);
    model.actions.addSheet('Two');
    model.actions.addSheet('Hidden');
    model.actions.setSheetState(model.raw.order[2], 'hidden');
  });

const CHANGING = ['Add sheet', 'Sheet options', 'Hidden sheets', 'Undo', 'Redo'];

/** Everything a person could try, after which the document must be as it was. */
async function tryToChange(view: Mounted) {
  const before = view.h.room.snapshot();
  const surface = view.input().parentElement as HTMLElement;
  for (const name of CHANGING) expect([name, view.queryByRole('button', { name })]).toEqual([name, null]);
  view.click(1, 1);
  view.type('x');
  view.key('F2');
  view.key('Delete');
  view.key('b', { ctrlKey: true });
  view.key('z', { ctrlKey: true });
  fireEvent.doubleClick(surface, { clientX: 100, clientY: 30 });
  fireEvent.doubleClick(surface, { clientX: 148, clientY: 12 });
  for (const point of [{ clientX: 100, clientY: 30 }, { clientX: 10, clientY: 30 }, { clientX: 100, clientY: 12 }]) {
    fireEvent.contextMenu(surface, point);
    expect(view.queryByRole('menu') === null).toBe(true);
  }
  const tab = view.getByRole('tab', { name: 'Sheet1' });
  fireEvent.doubleClick(tab);
  fireEvent.keyDown(tab, { key: 'F2' });
  fireEvent.contextMenu(tab);
  expect(view.queryByRole('textbox', { name: 'Sheet name' }) === null).toBe(true);
  expect(view.queryByRole('menu') === null).toBe(true);
  expect(tab.getAttribute('draggable')).toBe('false');
  const edge = { clientX: 148, clientY: 12, button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, edge);
  fireEvent.pointerMove(surface, { ...edge, clientX: 200 });
  fireEvent.pointerUp(surface, { ...edge, clientX: 200 });
  fireEvent.focus(view.bar());
  fireEvent.keyDown(view.bar(), { key: 'Enter' });
  await view.settle();
  view.click(1, 1);
  expect(view.bar().readOnly).toBe(true);
  expect(view.bar().value).toBe('kept');
  expect(view.h.room.snapshot()).toEqual(before);
}

const clipboard = () => ({ copy: mock(), cut: mock(), paste: mock() });

describe('reading only', () => {
  for (const role of ['viewer', 'commenter'] as const) {
    test(`a ${role} reads and copies, and nothing changes the sheet`, async () => {
      const calls = clipboard();
      const view = await mount(filled(), { clipboard: calls });
      await act(() => void view.h.room.setRole('ada', role));
      await view.settle();
      await tryToChange(view);
      fireEvent.copy(view.input());
      fireEvent.cut(view.input());
      fireEvent.paste(view.input());
      expect([calls.copy.mock.calls.length, calls.cut.mock.calls.length, calls.paste.mock.calls.length]).toEqual([1, 0, 0]);
    });
  }

  test('a viewer raised to editor writes into the cell already selected', async () => {
    const given = room();
    given.h.room.setRole('ada', 'viewer');
    const view = await mount(given);
    view.click(2, 2);
    const held = view.input();
    held.focus();
    expect(view.queryByRole('button', { name: 'Add sheet' })).toBe(null);
    await act(() => void view.h.room.setRole('ada', 'editor'));
    await view.settle();
    expect(view.queryByRole('button', { name: 'Add sheet' }) === null).toBe(false);
    expect(view.input() === held).toBe(true);
    expect(document.activeElement === held).toBe(true);
    expect(view.nameBox().value).toBe('B2');
    view.type('Venue');
    view.key('Enter');
    await view.settle();
    expect(view.stored(2, 2)).toBe('Venue');
  });

  test('a phone only reads', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === PHONE_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      await tryToChange(await mount(filled()));
    } finally {
      window.matchMedia = original;
    }
  });

  test('copy, cut and paste do nothing without a clipboard', async () => {
    const view = await mount(filled());
    const before = view.h.room.snapshot();
    fireEvent.copy(view.input());
    fireEvent.cut(view.input());
    fireEvent.paste(view.input());
    await view.settle();
    expect(view.h.room.snapshot()).toEqual(before);
  });
});

describe('names', () => {
  test('every control has one', async () => {
    const view = await mount(filled());
    view.click(1, 1);
    const controls = [...view.container.querySelectorAll<HTMLElement>('button, input, textarea, [role="tab"], progress')];
    expect(controls.length).toBeGreaterThan(8);
    const unnamed = controls.filter((el) => !(el.getAttribute('aria-label') ?? el.textContent ?? '').trim());
    expect(unnamed.map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  });
});
