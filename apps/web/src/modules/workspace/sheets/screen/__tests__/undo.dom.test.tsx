import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mount, person, room, useGridSize, type Mounted } from './support/mount';

useGridSize(beforeAll, afterAll);

async function enter(view: Mounted, text: string) {
  view.type(text);
  view.key('Enter');
  await view.settle();
}

async function press(view: Mounted, key: string, init: KeyboardEventInit = {}) {
  view.key(key, { ctrlKey: true, ...init });
  await view.settle();
}

const style = (view: Mounted, row: number, col: number) => view.serverModel((model) => model.view(model.raw.order[0]).styleAt(row, col));
const button = (view: Mounted, name: string) => view.getByRole('button', { name }) as HTMLButtonElement;
const off = (view: Mounted, name: string) => button(view, name).getAttribute('aria-disabled');

describe('undo and redo', () => {
  test('keys and buttons take a step back and do it again', async () => {
    const view = await mount();
    expect([off(view, 'Undo'), off(view, 'Redo')]).toEqual(['true', 'true']);
    await enter(view, '1');
    await enter(view, '2');
    await press(view, 'z');
    expect([view.stored(1, 1), view.stored(2, 1)]).toEqual([1, undefined]);
    await press(view, 'z', { shiftKey: true });
    expect(view.stored(2, 1)).toBe(2);
    await press(view, 'z', { ctrlKey: false, metaKey: true });
    await press(view, 'y');
    expect(view.stored(2, 1)).toBe(2);
    await userEvent.click(button(view, 'Undo'));
    await userEvent.click(button(view, 'Undo'));
    await view.settle();
    expect(view.stored(1, 1)).toBeUndefined();
    await userEvent.click(button(view, 'Redo'));
    await view.settle();
    expect(view.stored(1, 1)).toBe(1);
  });

  test('work from a tab, and leave the keys of a text field alone', async () => {
    const view = await mount();
    await enter(view, '1');
    fireEvent.keyDown(view.nameBox(), { key: 'z', ctrlKey: true });
    await view.settle();
    expect(view.stored(1, 1)).toBe(1);
    fireEvent.keyDown(view.getByRole('tab', { name: 'Sheet1' }), { key: 'z', ctrlKey: true });
    await view.settle();
    expect(view.stored(1, 1)).toBeUndefined();
  });

  test('open the sheet the step was on', async () => {
    const view = await mount(room((model) => void model.actions.addSheet('Two')));
    await enter(view, 'here');
    fireEvent.click(view.getByRole('tab', { name: 'Two' }));
    await press(view, 'z');
    expect(view.getByRole('tab', { name: 'Sheet1' }).getAttribute('aria-selected')).toBe('true');
    expect(view.stored(1, 1)).toBeUndefined();
  });

  test('take a value and its format as one, also between other steps', async () => {
    const view = await mount();
    await enter(view, '50%');
    fireEvent.contextMenu(view.input().parentElement as HTMLElement, { clientX: 10, clientY: 100 });
    await userEvent.click(await view.findByRole('menuitem', { name: 'Insert 1 row above' }));
    await view.settle();
    await press(view, 'z');
    expect([view.stored(1, 1), style(view, 1, 1)?.numFmt]).toEqual([0.5, expect.stringContaining('%')]);
    await press(view, 'z');
    expect([view.stored(1, 1), style(view, 1, 1)]).toEqual([undefined, undefined]);
    await press(view, 'y');
    expect([view.stored(1, 1), style(view, 1, 1)?.numFmt]).toEqual([0.5, expect.stringContaining('%')]);
  });

  test('leave what another wrote over, and take only the format', async () => {
    const view = await mount();
    await enter(view, '50%');
    const grace = await person(view.h, 'grace');
    await act(() => void grace.model().actions.setCells(grace.model().raw.order[0], [[1, 1, 7]]));
    await view.settle();
    await press(view, 'z');
    expect([view.stored(1, 1), style(view, 1, 1)]).toEqual([7, undefined]);
  });
});

describe('keys on the selected cells', () => {
  test('bold, italic and underline go on and off', async () => {
    const view = await mount();
    view.click(1, 1);
    view.click(2, 2, { shiftKey: true });
    await press(view, 'b');
    expect([style(view, 1, 1)?.bold, style(view, 2, 2)?.bold]).toEqual([true, true]);
    await press(view, 'i');
    await press(view, 'u');
    expect(style(view, 2, 1)).toEqual({ bold: true, italic: true, underline: true });
    await press(view, 'b');
    expect(style(view, 1, 1)).toEqual({ italic: true, underline: true });
  });

  test('Delete clears contents and keeps styles', async () => {
    const view = await mount();
    await enter(view, '50%');
    await enter(view, 'two');
    view.click(1, 1);
    view.click(3, 3, { shiftKey: true });
    view.key('Delete');
    await view.settle();
    expect([view.stored(1, 1), view.stored(2, 1)]).toEqual([undefined, undefined]);
    expect(style(view, 1, 1)?.numFmt).toBeTruthy();
    await press(view, 'z');
    expect([view.stored(1, 1), view.stored(2, 1)]).toEqual([0.5, 'two']);
  });
});
