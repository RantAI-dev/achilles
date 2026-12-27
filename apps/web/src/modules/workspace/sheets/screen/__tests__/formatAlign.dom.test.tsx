import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mount, room, useGridSize } from './support/mount';
import { press, pressed, select, style, undo } from './support/toolbar';

useGridSize(beforeAll, afterAll);

const ACROSS = ['Align left', 'Align centre', 'Align right'];
const DOWN = ['Align top', 'Align middle', 'Align bottom'];

describe('alignment', () => {
  test.each([
    ['Align left', { align: 'left' }],
    ['Align centre', { align: 'center' }],
    ['Align right', { align: 'right' }],
    ['Align top', { vAlign: 'top' }],
    ['Align middle', { vAlign: 'middle' }],
    ['Align bottom', { vAlign: 'bottom' }],
  ])('%s goes on the selection, and a second press takes it off', async (name, stored) => {
    const view = await mount();
    await select(view, 1, 1, { row: 2, col: 2 });
    expect(pressed(view, name)).toBe(false);
    await press(view, name);
    expect([style(view, 1, 1), style(view, 2, 2), pressed(view, name)]).toEqual([stored, stored, true]);
    await press(view, name);
    expect(style(view, 2, 2)).toBeUndefined();
    await undo(view);
    expect(style(view, 2, 2)).toEqual(stored);
  });

  test('shows one of each direction', async () => {
    const view = await mount();
    await select(view, 1, 1);
    await press(view, 'Align right');
    await press(view, 'Align top');
    await press(view, 'Align left');
    expect(ACROSS.map((name) => pressed(view, name))).toEqual([true, false, false]);
    expect(DOWN.map((name) => pressed(view, name))).toEqual([true, false, false]);
    expect(style(view, 1, 1)).toEqual({ align: 'left', vAlign: 'top' });
  });
});

describe('clear formatting', () => {
  const styled = () =>
    room((model) => {
      const sheet = model.raw.order[0];
      model.actions.setCells(sheet, [[1, 1, 5]]);
      model.actions.setStyle(sheet, { top: 1, left: 1, bottom: 2, right: 2 }, { bold: true, numFmt: '0.00', fill: '#D93025' });
    });

  test.each(['the button', 'Ctrl+backslash'])('by %s takes every style and keeps the values', async (way) => {
    const view = await mount(styled());
    await select(view, 1, 1, { row: 2, col: 2 });
    if (way === 'the button') await press(view, 'Clear formatting');
    else {
      view.key('\\', { ctrlKey: true, code: 'Backslash' });
      await view.settle();
    }
    expect([style(view, 1, 1), style(view, 2, 2), view.stored(1, 1)]).toEqual([undefined, undefined, 5]);
    await undo(view);
    expect(style(view, 2, 2)?.bold).toBe(true);
  });
});
