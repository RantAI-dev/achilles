import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { mount, room, useGridSize } from './support/mount';
import { other } from './support/others';
import { button, press, pressed, select, style, toolbar, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

const TOGGLES = ['Bold', 'Italic', 'Underline', 'Strikethrough', 'Wrap text'] as const;
const stops = (bar: HTMLElement) => within(bar).getAllByRole('button').filter((el) => el.tabIndex === 0);

describe('the toolbar', () => {
  test('stands above the formula bar with Undo and Redo, and is one tab stop', async () => {
    const view = await mount();
    const bar = toolbar(view);
    expect(Boolean(bar.compareDocumentPosition(view.bar()) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(view.getAllByRole('button', { name: 'Undo' })).toEqual([button(view, 'Undo')]);
    expect(view.getAllByRole('button', { name: 'Redo' })).toEqual([button(view, 'Redo')]);
    expect(stops(bar).length).toBe(1);
  });

  test('Alt+F10 goes into it, arrows, Home and End move inside, Escape goes back', async () => {
    const view = await mount();
    await select(view, 2, 2);
    view.key('F10', { altKey: true });
    const all = within(toolbar(view)).getAllByRole('button');
    expect(document.activeElement).toBe(all[0]);
    const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name });
    key('ArrowRight');
    expect(document.activeElement).toBe(all[1]);
    key('End');
    expect(document.activeElement).toBe(all[all.length - 1]);
    key('ArrowRight');
    expect(document.activeElement).toBe(all[0]);
    key('ArrowLeft');
    expect(document.activeElement).toBe(all[all.length - 1]);
    key('Home');
    expect(document.activeElement).toBe(all[0]);
    key('ArrowRight');
    expect(stops(toolbar(view))).toEqual([all[1]]);
    key('Escape');
    expect(document.activeElement).toBe(view.input());
    view.key('F10', { altKey: true });
    expect(document.activeElement).toBe(all[1]);
    expect(view.nameBox().value).toBe('B2');
  });

  test('is not there for someone who may only read', async () => {
    const view = await mount();
    await select(view, 1, 1);
    view.key('F10', { altKey: true });
    await act(() => void view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(view.queryByRole('toolbar') === null).toBe(true);
    expect(document.activeElement).toBe(view.input());
  });

  test('is not there on a phone', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === PHONE_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const view = await mount();
      expect(view.queryByRole('toolbar') === null).toBe(true);
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('what the toolbar shows', () => {
  const styled = () =>
    room((model) => {
      const sheet = model.raw.order[0];
      const one = { top: 1, left: 1, bottom: 1, right: 1 };
      model.actions.setStyle(sheet, one, { bold: true, italic: true, underline: true, strike: true, wrap: true });
      model.actions.merge(sheet, { top: 3, left: 1, bottom: 4, right: 2 });
      model.actions.setStyle(sheet, { top: 3, left: 1, bottom: 3, right: 1 }, { bold: true });
    });

  test('is the active cell, the anchor of a merge', async () => {
    const view = await mount(styled());
    await select(view, 1, 1);
    expect(TOGGLES.map((name) => pressed(view, name))).toEqual([true, true, true, true, true]);
    await select(view, 2, 1);
    expect(TOGGLES.map((name) => pressed(view, name))).toEqual([false, false, false, false, false]);
    await select(view, 4, 2);
    expect(pressed(view, 'Bold')).toBe(true);
  });

  test('follows what another person changes', async () => {
    const view = await mount();
    await select(view, 1, 1);
    const grace = await other(view);
    await grace((model) => void model.actions.setStyle(model.raw.order[0], { top: 1, left: 1, bottom: 1, right: 1 }, { italic: true }));
    expect(pressed(view, 'Italic')).toBe(true);
  });

  test('a press takes neither the selection nor the focus from the grid', async () => {
    const view = await mount();
    await select(view, 2, 2, { row: 3, col: 3 });
    await press(view, 'Bold');
    expect(document.activeElement).toBe(view.input());
    expect(view.nameBox().value).toBe('B2:C3');
    await userEvent.click(toolbar(view));
    expect(document.activeElement).toBe(view.input());
    expect(view.nameBox().value).toBe('B2:C3');
  });
});

describe('a format', () => {
  test('goes on the whole selection as one step to undo', async () => {
    const view = await mount();
    await select(view, 1, 1, { row: 3, col: 2 });
    await press(view, 'Strikethrough');
    expect([style(view, 1, 1), style(view, 3, 2)]).toEqual([{ strike: true }, { strike: true }]);
    expect(pressed(view, 'Strikethrough')).toBe(true);
    await press(view, 'Wrap text');
    await undo(view);
    expect(style(view, 3, 2)).toEqual({ strike: true });
    await undo(view);
    expect([style(view, 1, 1), style(view, 3, 2)]).toEqual([undefined, undefined]);
  });

  test('is taken off when the active cell has it', async () => {
    const view = await mount();
    await select(view, 1, 1);
    await press(view, 'Bold');
    await select(view, 1, 1, { row: 2, col: 2 });
    await press(view, 'Bold');
    expect([style(view, 1, 1), style(view, 2, 2)]).toEqual([undefined, undefined]);
  });

  test('acts on the edited cell, and the edit stays open with its text and caret', async () => {
    const view = await mount();
    await select(view, 1, 1, { row: 2, col: 2 });
    view.type('unsent');
    view.input().setSelectionRange(2, 2);
    await press(view, 'Bold');
    await press(view, 'Italic');
    expect(document.activeElement).toBe(view.input());
    expect([view.input().value, view.input().selectionStart, view.bar().value]).toEqual(['unsent', 2, 'unsent']);
    expect([view.stored(1, 1), style(view, 1, 1), style(view, 2, 2)]).toEqual([undefined, { bold: true, italic: true }, undefined]);
    view.key('Enter');
    await view.settle();
    expect([view.stored(1, 1), style(view, 1, 1)]).toEqual(['unsent', { bold: true, italic: true }]);
  });
});
