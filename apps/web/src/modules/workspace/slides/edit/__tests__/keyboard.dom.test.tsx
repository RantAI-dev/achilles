import { describe, expect, it } from 'bun:test';
import { act, fireEvent, waitFor } from '@testing-library/react';
import { emu, image, page, shape } from '../../stage/__tests__/slideFixtures';
import { a, b, mount } from './overlayHarness';

type Ui = ReturnType<typeof mount>;
/** As the browser would: on whatever has the focus. `false` when the key was taken. */
const press = (key: string, init: object = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const focused = () => (document.activeElement as HTMLElement | null)?.dataset?.id ?? null;
const enter = (ui: Ui, id: string) => act(() => ui.box(id).focus());

describe('walking the boxes', () => {
  it('goes forward and back with Tab, taking the focus along, and lets it out at either end', () => {
    const ui = mount([a, b]);
    enter(ui, 'a');
    ui.click(700, 500);
    expect(document.activeElement).toBe(ui.root);
    expect(press('Tab')).toBe(false);
    expect([ui.selected(), focused()]).toEqual([['a'], 'a']);
    press('Tab');
    expect([ui.selected(), focused()]).toEqual([['b'], 'b']);
    expect(press('Tab')).toBe(true);
    press('Tab', { shiftKey: true });
    expect(focused()).toBe('a');
    expect(press('Tab', { shiftKey: true })).toBe(true);
  });

  it('takes a group as one, and its boxes one by one once in it', () => {
    const grouped = [shape('a', { group: 'g' }), shape('c', { group: 'g' }), shape('d', {})];
    const ui = mount(grouped);
    enter(ui, 'a');
    press('Tab');
    expect(ui.selected()).toEqual(['d']);
    press('Tab', { shiftKey: true });
    expect(ui.selected()).toEqual(['a', 'c']);
    ui.unmount();
    const inside = mount(grouped, { selection: ['a'] });
    enter(inside, 'a');
    press('Tab');
    expect(inside.selected()).toEqual(['c']);
    press('Escape');
    expect(inside.selected()).toEqual(['a', 'c']);
    press('Escape');
    expect(inside.selected()).toEqual([]);
    expect(press('Escape')).toBe(true);
  });

  it('selects the box a screen reader or Space activates', () => {
    const ui = mount();
    fireEvent.click(ui.box('b'));
    expect(ui.selected()).toEqual(['b']);
    fireEvent.click(ui.box('a'), { shiftKey: true });
    expect(ui.selected()).toEqual(['a', 'b']);
  });
});

describe('keys on the selection', () => {
  const chosen = (elements = [a, b], selection = ['a']) => {
    const ui = mount(elements, { selection });
    enter(ui, selection[0] ?? elements[0].id);
    return ui;
  };

  it('move and turn it, one placing for each press', () => {
    const ui = chosen();
    expect(press('ArrowRight')).toBe(false);
    press('ArrowDown', { shiftKey: true });
    press('ArrowRight', { altKey: true });
    expect(ui.calls.place).toEqual([
      [{ a: { frame: [emu(11), emu(20), emu(200), emu(100)], rot: 0, flip: null } }, false],
      [{ a: { frame: [emu(10), emu(30), emu(200), emu(100)], rot: 0, flip: null } }, false],
      [{ a: { frame: [emu(10), emu(20), emu(200), emu(100)], rot: 15 * 60_000, flip: null } }, false],
    ]);
  });

  it('say the new place once, when the keys rest', async () => {
    const ui = chosen();
    const status = ui.find('[aria-live="polite"]')!;
    press('ArrowRight');
    ui.change({ page: page([shape('a', { frame: [emu(11), emu(20), emu(200), emu(100)] }), b]) });
    press('ArrowRight');
    expect(status.textContent).toBe('');
    await waitFor(() => expect(status.textContent).toBe('Shape moved to 12, 20'));
    press('ArrowLeft', { altKey: true });
    await waitFor(() => expect(status.textContent).toBe('Shape turned to 345 degrees'));
  });

  it('pass every command that is no move', () => {
    const ui = chosen();
    press('Delete');
    press('d', { ctrlKey: true });
    press('ArrowUp', { ctrlKey: true, shiftKey: true });
    press('g', { ctrlKey: true, altKey: true });
    press('z', { ctrlKey: true });
    press('y', { ctrlKey: true });
    press('a', { ctrlKey: true });
    expect(ui.calls.command).toEqual(['remove', 'duplicate', 'front', 'group', 'undo', 'redo', 'selectAll']);
    expect(ui.selected()).toEqual(['a', 'b']);
    expect(ui.calls.place).toEqual([]);
  });

  it('leave a key alone when there is nothing to do with it', () => {
    const ui = chosen([a], []);
    for (const key of ['ArrowLeft', 'Delete', 'q']) expect(press(key)).toBe(true);
    expect(press('z', { ctrlKey: true })).toBe(false);
    expect(ui.calls.command).toEqual(['undo']);
  });

  it('edit with Enter or a letter, which the editor still gets', () => {
    const ui = chosen();
    expect(press('Enter')).toBe(false);
    expect(press('q')).toBe(true);
    expect(ui.calls.edit).toEqual([['a', null], ['a', null]]);
    ui.unmount();
    const picture = chosen([image('a')]);
    press('Enter');
    expect(picture.calls.edit).toEqual([]);
  });

  it('do nothing but walk, select and copy for a reader', () => {
    const ui = mount([a, b], { selection: ['a'], editable: false });
    enter(ui, 'a');
    for (const key of ['ArrowLeft', 'Delete', 'Enter', 'q']) press(key);
    press('z', { ctrlKey: true });
    expect([ui.calls.place, ui.calls.command, ui.calls.edit]).toEqual([[], [], []]);
    press('a', { ctrlKey: true });
    press('Tab');
    expect(ui.calls.command).toEqual(['selectAll']);
    expect(ui.selected()).toEqual(['b']);
    for (const type of ['copy', 'cut', 'paste'] as const) fireEvent[type](document.activeElement!);
    expect(ui.calls.clipboard).toEqual(['copy']);
  });

  it('are Cmd on a Mac', () => {
    const ui = mount([a], { selection: ['a'], mac: true });
    enter(ui, 'a');
    press('d', { ctrlKey: true });
    press('d', { metaKey: true });
    expect(ui.calls.command).toEqual(['duplicate']);
  });
});

describe('a focused box that goes away', () => {
  it('gives the focus to the overlay after a command, so that the keys go on', () => {
    const ui = mount([a, b], { selection: ['a'] });
    enter(ui, 'a');
    press('Delete');
    ui.change({ page: page([b]) });
    expect(document.activeElement).toBe(ui.root);
    press('Tab');
    expect([ui.selected(), focused()]).toEqual([['b'], 'b']);
  });

  it('gives it when another removes the box too', () => {
    const ui = mount();
    enter(ui, 'b');
    ui.change({ page: page([a]) });
    expect(document.activeElement).toBe(ui.root);
  });

  it('never takes the focus from somewhere else, or while a text is edited', () => {
    const field = document.body.appendChild(document.createElement('input'));
    const ui = mount();
    enter(ui, 'a');
    act(() => field.focus());
    ui.change({ page: page([b]) });
    expect(document.activeElement).toBe(field);
    act(() => field.blur());
    // The focus had left the overlay before the box went.
    ui.change({ page: page([]) });
    expect(document.activeElement).toBe(document.body);
    ui.change({ page: page([a, b]) });
    enter(ui, 'a');
    ui.change({ page: page([b]), editing: 'b' });
    expect(document.activeElement).toBe(document.body);
    field.remove();
  });
});

describe('the clipboard', () => {
  it('is passed on while a box or the page has the focus, and not otherwise', () => {
    const ui = mount();
    fireEvent.paste(document.body);
    expect(ui.calls.clipboard).toEqual([]);
    ui.click(50, 50);
    fireEvent.copy(document.activeElement!);
    fireEvent.cut(document.activeElement!);
    ui.click(700, 500);
    fireEvent.paste(document.activeElement!);
    expect(ui.calls.clipboard).toEqual(['copy', 'cut', 'paste']);
    ui.change({ editing: 'a' });
    fireEvent.copy(document.activeElement!);
    expect(ui.calls.clipboard).toHaveLength(3);
  });
});

describe('editing text', () => {
  it('leaves the keys to the editor, and gives the box the focus back afterwards', () => {
    const ui = mount([a, b], { selection: ['a'] });
    enter(ui, 'a');
    ui.change({ editing: 'a' });
    press('Delete');
    expect(ui.calls.command).toEqual([]);
    expect(ui.handle('se') === null).toBe(true);
    act(() => (document.activeElement as HTMLElement).blur());
    ui.change({ editing: null });
    expect(focused()).toBe('a');
  });

  it('leaves the focus where it went when the edit ends by a press elsewhere', () => {
    const ui = mount([a, b], { selection: ['a'], editing: 'a' });
    ui.click(450, 350);
    expect(focused()).toBe('b');
    ui.change({ editing: null });
    expect(focused()).toBe('b');
  });
});
