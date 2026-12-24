// A rename or resize field that goes away under the person's hands gives back what they typed.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { PHONE_QUERY } from '../../../../../lib/phone';
import type { SheetModel } from '../../model/types';
import { mount, room, useGridSize, type Mounted } from './support/mount';
import { openMenu, other, rowHeader } from './support/others';

useGridSize(beforeAll, afterAll);

const twoSheets = () => room((model) => void model.actions.addSheet('Two'));
const remove = (model: SheetModel) => void model.actions.deleteSheet(model.raw.order[0]);
const hide = (model: SheetModel) => void model.actions.setSheetState(model.raw.order[0], 'hidden');

const notices = (view: Mounted) => view.queryByRole('region', { name: 'Notices' })?.textContent ?? '';
const role = async (view: Mounted, value: 'viewer') => {
  await act(() => void view.h.room.setRole('ada', value));
  await view.settle();
  await act(() => view.h.advance(5_000));
  await view.settle(180);
};

interface Field {
  open(view: Mounted): Promise<HTMLInputElement>;
  typed: string;
  lost: string;
}

const rename: Field = {
  open: async (view) => {
    fireEvent.doubleClick(view.getByRole('tab', { name: 'Sheet1' }));
    return view.getByRole('textbox', { name: 'Sheet name' }) as HTMLInputElement;
  },
  typed: 'Budget',
  lost: 'The new name was not saved',
};
const resize: Field = {
  open: async (view) => {
    openMenu(view, rowHeader(1));
    await userEvent.click(await view.findByRole('menuitem', { name: 'Resize row…' }));
    return (await view.findByRole('spinbutton', { name: 'Height in pixels' })) as HTMLInputElement;
  },
  typed: '200',
  lost: 'The new size was not saved',
};

const names = (view: Mounted) => view.serverModel((model) => model.raw.order.map((id) => model.raw.sheets.get(id)!.name));

describe.each([
  ['rename field', rename],
  ['resize dialog', resize],
] as const)('the %s', (_what, field) => {
  const gone: [how: string, happens: (view: Mounted) => Promise<void>, reason: string][] = [
    ['its sheet is deleted', async (view) => (await other(view))(remove), 'its sheet was deleted'],
    ['its sheet is hidden', async (view) => (await other(view))(hide), 'its sheet was hidden'],
    ['the right is lowered', (view) => role(view, 'viewer'), 'you can no longer edit'],
  ];

  test.each(gone)('hands the text back when %s', async (_how, happens, reason) => {
    const view = await mount(twoSheets());
    const input = await field.open(view);
    fireEvent.change(input, { target: { value: field.typed } });
    await happens(view);

    await waitFor(() => expect(notices(view)).toContain(`${field.lost}: ${reason}.`));
    expect(view.getByRole('region', { name: 'Notices' }).querySelector('code')?.textContent).toBe(field.typed);
    await waitFor(() => expect(document.activeElement).toBe(view.input()));
    expect(names(view)).not.toContain('Budget');
    expectAbsent(view.queryByRole('alert'));
  });

  test('says nothing when nothing was typed, and leaves the focus on the grid', async () => {
    const view = await mount(twoSheets());
    await field.open(view);
    await (await other(view))(remove);

    await waitFor(() => expect(document.activeElement).toBe(view.input()));
    expect(notices(view)).not.toContain(field.lost);
  });

  test('says nothing after Escape', async () => {
    const view = await mount(twoSheets());
    const input = await field.open(view);
    fireEvent.change(input, { target: { value: field.typed } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await view.settle();
    expect(notices(view)).toBe('');
  });
});

/** A window that a test narrows to a phone's and widens again. */
function phoneWindow() {
  const original = window.matchMedia;
  const listeners = new Set<() => void>();
  let narrow = false;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return narrow && query === PHONE_QUERY;
    },
    media: query,
    addEventListener: (_type: string, run: () => void) => listeners.add(run),
    removeEventListener: (_type: string, run: () => void) => listeners.delete(run),
  })) as unknown as typeof window.matchMedia;
  return {
    set: (phone: boolean) =>
      act(() => {
        narrow = phone;
        for (const run of [...listeners]) run();
      }),
    restore: () => void (window.matchMedia = original),
  };
}

test('a rename field does not come back with the right', async () => {
  const screen = phoneWindow();
  try {
    const view = await mount(twoSheets());
    await rename.open(view);
    await screen.set(true);
    await screen.set(false);
    await view.findByRole('button', { name: 'Sheet options' });
    expectAbsent(view.queryByRole('textbox', { name: 'Sheet name' }));
  } finally {
    screen.restore();
  }
});

test('a name typed when the document is loaded anew is handed back', async () => {
  const view = await mount(twoSheets());
  const input = await rename.open(view);
  fireEvent.change(input, { target: { value: 'Budget' } });
  await act(() => void view.h.room.restore(view.h.room.snapshot()));
  await view.settle();
  await act(() => view.h.advance(5_000));
  await view.settle(180);

  expect(notices(view)).toContain('The new name was not saved: the document had to be loaded again.');
  await waitFor(() => expect(document.activeElement).toBe(view.input()));
});
