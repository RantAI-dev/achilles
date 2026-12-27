import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mount, room, useGridSize, type Mounted } from './support/mount';
import { button, pressed, press, select, style, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

/** A popover or menu that a toolbar button opens. */
async function open(view: Mounted, name: string | RegExp, role: 'dialog' | 'menu' = 'dialog') {
  await userEvent.click(button(view, name));
  return view.findByRole(role);
}

/** Waits for the popup to be gone and the focus to be back. */
async function settled(view: Mounted) {
  await view.settle(120);
  expect(view.queryByRole('dialog') === null && view.queryByRole('menu') === null).toBe(true);
  expect(document.activeElement).toBe(view.input());
}

describe('font size', () => {
  const styled = () =>
    room((model) => void model.actions.setStyle(model.raw.order[0], { top: 1, left: 1, bottom: 1, right: 1 }, { size: 18 }));

  test('shows the size of the active cell, 10 where it has none', async () => {
    const view = await mount(styled());
    await select(view, 1, 1);
    expect(button(view, /^Font size/).textContent).toBe('18');
    await select(view, 2, 1);
    expect(button(view, /^Font size/).textContent).toBe('10');
  });

  test('offers 6 to 36 and sets the chosen one on the selection', async () => {
    const view = await mount();
    await select(view, 1, 1, { row: 2, col: 2 });
    const popup = within(await open(view, /^Font size/));
    const offered = popup.getAllByRole('button').map((el) => el.textContent).filter((text) => /^\d+$/.test(text ?? ''));
    expect([offered[0], offered[offered.length - 1]]).toEqual(['6', '36']);
    await userEvent.click(popup.getByRole('button', { name: '14' }));
    await settled(view);
    expect([style(view, 1, 1)?.size, style(view, 2, 2)?.size]).toEqual([14, 14]);
    await undo(view);
    expect(style(view, 2, 2)).toBeUndefined();
  });

  test('takes a typed size, and refuses one past the limits at the field', async () => {
    const view = await mount();
    await select(view, 1, 1);
    const popup = within(await open(view, /^Font size/));
    const field = popup.getByRole('textbox', { name: 'Font size' });
    for (const wrong of ['0', '410', 'big']) {
      await userEvent.clear(field);
      await userEvent.type(field, `${wrong}{Enter}`);
      expect(popup.getByRole('alert').textContent).toContain('1 to 409');
      expect(field.getAttribute('aria-invalid')).toBe('true');
    }
    await view.settle();
    expect(style(view, 1, 1)).toBeUndefined();
    await userEvent.clear(field);
    await userEvent.type(field, '409{Enter}');
    await settled(view);
    expect(style(view, 1, 1)?.size).toBe(409);
  });
});

describe('font', () => {
  test('offers the default and fonts every system has, each in its own face', async () => {
    const view = await mount();
    await select(view, 1, 1);
    const menu = within(await open(view, 'Font: Default', 'menu'));
    const items = menu.getAllByRole('menuitemradio');
    expect(items[0].textContent).toBe('Default');
    expect(items.length >= 6 && items.length <= 7).toBe(true);
    for (const item of items.slice(1)) {
      expect(item.querySelector<HTMLElement>('[style]')?.style.fontFamily).toContain(item.textContent!);
    }
    await userEvent.click(menu.getByRole('menuitemradio', { name: 'Georgia' }));
    await settled(view);
    expect(style(view, 1, 1)?.font).toBe('Georgia');
    const again = within(await open(view, 'Font: Georgia', 'menu'));
    expect(again.getByRole('menuitemradio', { name: 'Georgia' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(again.getByRole('menuitemradio', { name: 'Default' }));
    await settled(view);
    expect(style(view, 1, 1)).toBeUndefined();
  });
});

describe.each(['Text colour', 'Fill colour'])('%s', (label) => {
  const key = label === 'Text colour' ? 'color' : 'fill';

  test('sets a palette colour, one of your own, or none', async () => {
    const view = await mount();
    await select(view, 1, 1);
    let popup = within(await open(view, label));
    await userEvent.click(popup.getByRole('button', { name: 'Red' }));
    await settled(view);
    expect(style(view, 1, 1)?.[key]).toBe('#D93025');
    popup = within(await open(view, label));
    expect(popup.getByRole('button', { name: 'Red' }).getAttribute('aria-pressed')).toBe('true');
    const field = popup.getByRole('textbox', { name: 'Own colour' });
    await userEvent.clear(field);
    await userEvent.type(field, 'red{Enter}');
    expect(popup.getByRole('alert').textContent).toContain('#RRGGBB');
    await userEvent.clear(field);
    await userEvent.type(field, '#12ab34{Enter}');
    await settled(view);
    expect(style(view, 1, 1)?.[key]).toBe('#12ab34');
    popup = within(await open(view, label));
    await userEvent.click(popup.getByRole('button', { name: 'None' }));
    await settled(view);
    expect(style(view, 1, 1)).toBeUndefined();
  });
});

describe('the colour buttons', () => {
  test('show the colour of the active cell and leave the focus ring alone', async () => {
    const view = await mount(
      room((model) => void model.actions.setStyle(model.raw.order[0], { top: 1, left: 1, bottom: 1, right: 1 }, { color: '#D93025' })),
    );
    await select(view, 1, 1);
    const own = button(view, 'Text colour').style;
    // The focus ring is a box shadow, so the colour must not be one.
    expect([own.borderBottomColor, own.boxShadow]).toEqual(['#D93025', '']);
    expect(button(view, 'Fill colour').style.borderBottomColor).toBe('');
  });
});

describe('a popover', () => {
  test('closed by Escape gives the focus to the grid', async () => {
    const view = await mount();
    await select(view, 2, 2);
    await open(view, 'Text colour');
    await userEvent.keyboard('{Escape}');
    await settled(view);
    expect(view.nameBox().value).toBe('B2');
  });

  test('opened while a cell is edited leaves the edit open', async () => {
    const view = await mount();
    await select(view, 1, 1);
    view.type('unsent');
    const popup = within(await open(view, /^Font size/));
    await userEvent.click(popup.getByRole('button', { name: '24' }));
    await settled(view);
    expect([view.input().value, view.stored(1, 1), style(view, 1, 1)?.size]).toEqual(['unsent', undefined, 24]);
  });
});

describe('strikethrough keys', () => {
  test.each([
    ['Alt+Shift+5', { altKey: true, shiftKey: true, code: 'Digit5', key: '%' }],
    ['Ctrl+Shift+X', { ctrlKey: true, shiftKey: true, code: 'KeyX', key: 'X' }],
  ])('%s switches it, also while editing', async (_, { key, ...init }) => {
    const view = await mount();
    await select(view, 1, 1);
    view.key(key, init);
    await view.settle();
    expect(pressed(view, 'Strikethrough')).toBe(true);
    view.type('typed');
    view.key(key, init);
    await view.settle();
    expect([style(view, 1, 1), view.input().value, view.stored(1, 1)]).toEqual([undefined, 'typed', undefined]);
    await press(view, 'Strikethrough');
    expect(style(view, 1, 1)?.strike).toBe(true);
  });
});
