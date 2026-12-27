import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SheetStyle } from '../../model/types';
import { mount, room, useGridSize, type Mounted, type Room } from './support/mount';
import { button, press, pressed, select, style, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

const format = (view: Mounted, row = 1, col = 1) => style(view, row, col)?.numFmt;

/** A room with values in column A, styled as given. */
function values(cells: (number | string)[], styles: SheetStyle[] = [], locale?: string): Room {
  const given = room((model) => {
    const sheet = model.raw.order[0];
    model.actions.setCells(sheet, cells.map((value, i) => [i + 1, 1, value] as const));
    styles.forEach((one, i) => model.actions.setStyle(sheet, { top: i + 1, left: 1, bottom: i + 1, right: 1 }, one));
  });
  if (locale) given.h.room.doc.getMap('settings').set('locale', locale);
  return given;
}

async function openMenu(view: Mounted) {
  await userEvent.click(button(view, /^Number format/));
  return within(await view.findByRole('menu'));
}

async function settled(view: Mounted) {
  await view.settle(120);
  expect(view.queryByRole('menu') === null && view.queryByRole('dialog') === null).toBe(true);
  expect(document.activeElement).toBe(view.input());
}

const DATES = ['Date', 'Time', 'Date and time', 'Text'];

describe('the menu of number formats', () => {
  test.each([
    ['en-US', ['1234.56', '1,234.56', '12.34%', '$1,234.56', '€1,234.56', '£1,234.56', '¥1,235', 'Rp1,235'], '12/23/2026'],
    ['id-ID', ['1234,56', '1.234,56', '12,34%', '$1.234,56', '€1.234,56', '£1.234,56', '¥1.235', 'Rp1.235'], '23/12/2026'],
  ])('shows each format as it looks in %s', async (locale, numbers, date) => {
    const view = await mount(values([], [], locale));
    await select(view, 1, 1);
    const items = (await openMenu(view)).getAllByRole('menuitemradio');
    const labels = ['General', 'Number', 'Percent', 'US dollar', 'Euro', 'Pound', 'Yen', 'Rupiah', ...DATES];
    const examples = [...numbers, date, '15:30:00', `${date} 15:30:00`, numbers[0]];
    expect(items.map((item) => item.textContent)).toEqual(labels.map((label, i) => label + examples[i]));
  });

  test('sets the chosen format on the selection and marks it', async () => {
    const view = await mount();
    await select(view, 1, 1, { row: 2, col: 2 });
    expect(button(view, /^Number format/).textContent).toBe('General');
    let menu = await openMenu(view);
    expect(menu.getByRole('menuitemradio', { name: /^General/ }).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(menu.getByRole('menuitemradio', { name: /^Rupiah/ }));
    await settled(view);
    expect([format(view, 1, 1), format(view, 2, 2)]).toEqual(['"Rp"#,##0', '"Rp"#,##0']);
    expect(button(view, 'Number format: Currency').textContent).toBe('Currency');
    menu = await openMenu(view);
    expect(menu.getByRole('menuitemradio', { name: /^Rupiah/ }).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(menu.getByRole('menuitemradio', { name: /^General/ }));
    await settled(view);
    expect(style(view, 2, 2)).toBeUndefined();
    await undo(view);
    expect(format(view, 2, 2)).toBe('"Rp"#,##0');
  });

  test('takes a format code of one\'s own, and refuses one of no or too many characters', async () => {
    const view = await mount(values([1], [{ numFmt: '0.0' }]));
    await select(view, 1, 1);
    await userEvent.click((await openMenu(view)).getByRole('menuitem', { name: 'Custom format…' }));
    const dialog = within(await view.findByRole('dialog', { name: 'Custom number format' }));
    const field = dialog.getByRole('textbox', { name: 'Format code' }) as HTMLInputElement;
    await view.settle(120);
    expect([field.value, document.activeElement === field]).toEqual(['0.0', true]);
    for (const wrong of ['', 'x'.repeat(256)]) {
      await userEvent.clear(field);
      if (wrong) await userEvent.type(field, wrong);
      await userEvent.click(dialog.getByRole('button', { name: 'Apply' }));
      expect(dialog.getByRole('alert').textContent).toContain('1 to 255');
      expect(field.getAttribute('aria-invalid')).toBe('true');
    }
    await view.settle();
    expect(format(view)).toBe('0.0');
    await userEvent.clear(field);
    await userEvent.type(field, '0 "kg"{Enter}');
    await settled(view);
    expect(format(view)).toBe('0 "kg"');
  });

  test('leaves the format when the dialog is closed without it', async () => {
    const view = await mount();
    await select(view, 1, 1);
    await userEvent.click((await openMenu(view)).getByRole('menuitem', { name: 'Custom format…' }));
    await view.findByRole('dialog');
    await userEvent.keyboard('{Escape}');
    await settled(view);
    expect(style(view, 1, 1)).toBeUndefined();
  });
});

describe('the buttons of the numbers', () => {
  test('Percent formats as percent and shows that it is', async () => {
    const view = await mount();
    await select(view, 1, 1);
    expect(pressed(view, 'Percent')).toBe(false);
    await press(view, 'Percent');
    expect([format(view), pressed(view, 'Percent')]).toEqual(['0.00%', true]);
  });

  test('add and take decimals of the format of the active cell, for the whole selection', async () => {
    const view = await mount(values([1, 2], [{ numFmt: '$#,##0.00' }]));
    await select(view, 1, 1, { row: 2, col: 1 });
    await press(view, 'More decimals');
    expect([format(view, 1), format(view, 2)]).toEqual(['$#,##0.000', '$#,##0.000']);
    await press(view, 'Fewer decimals');
    await press(view, 'Fewer decimals');
    expect([format(view, 1), format(view, 2)]).toEqual(['$#,##0.0', '$#,##0.0']);
  });

  test.each([
    [1.25, '0.000', '0.0'],
    [7, '0.0', '0'],
    [2.5e-7, '0.00E+00', '0E+00'],
    ['words', '0.0', '0'],
  ])('start from what %p shows where it has no format', async (value, more, fewer) => {
    const view = await mount(values([value]));
    await select(view, 1, 1);
    await press(view, 'More decimals');
    expect(format(view)).toBe(more);
    await undo(view);
    await select(view, 1, 1);
    await press(view, 'Fewer decimals');
    expect(format(view)).toBe(fewer);
  });
});

describe('the keys of the number formats', () => {
  const chord = (digit: number, key: string) => ({ key, init: { ctrlKey: true, shiftKey: true, code: `Digit${digit}` } });

  test('work by the place of the key, whatever it types', async () => {
    const view = await mount();
    await select(view, 1, 1);
    const set: (string | undefined)[] = [];
    for (const [i, typed] of ['!', '@', '#', '$', '%', '^'].entries()) {
      const { key, init } = chord(i + 1, typed);
      view.key(key, init);
      await view.settle();
      set.push(format(view));
    }
    expect(set).toEqual(['#,##0.00', 'h:mm:ss', 'm/d/yyyy', '$#,##0.00', '0.00%', '0.00E+00']);
  });

  test('set the money of the locale, also while a cell is edited', async () => {
    const view = await mount(values([], [], 'id-ID'));
    await select(view, 1, 1);
    view.type('12');
    view.key('4', { ctrlKey: true, shiftKey: true, code: 'Digit4' });
    await view.settle();
    expect([format(view), view.input().value, view.stored(1, 1)]).toEqual(['"Rp"#,##0', '12', undefined]);
  });

  test('are not read from the name box', async () => {
    const view = await mount();
    await select(view, 1, 1);
    view.nameBox().focus();
    await userEvent.keyboard('{Control>}{Shift>}5{/Shift}{/Control}');
    await view.settle();
    expect(style(view, 1, 1)).toBeUndefined();
  });
});
