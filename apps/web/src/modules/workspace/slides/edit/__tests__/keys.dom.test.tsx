import { describe, expect, it } from 'bun:test';
import { render } from '@testing-library/react';
import { commandFor, type EditCommand, type KeyPress } from '../keys';

const press = (key: string, over: Partial<KeyPress> = {}): KeyPress => ({
  key,
  code: '',
  keyCode: 0,
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  isComposing: false,
  target: null,
  ...over,
});
const command = (name: EditCommand) => ({ type: 'command' as const, command: name });
const ctrl = { ctrlKey: true };
const shift = { shiftKey: true };
const alt = { altKey: true };

describe('the key table', () => {
  it('moves by a pixel, with Shift by ten', () => {
    expect(commandFor(press('ArrowLeft'), false)).toEqual({ type: 'move', by: [-9_525, 0] });
    expect(commandFor(press('ArrowRight', shift), false)).toEqual({ type: 'move', by: [95_250, 0] });
    expect(commandFor(press('ArrowUp'), false)).toEqual({ type: 'move', by: [0, -9_525] });
    expect(commandFor(press('ArrowDown'), false)).toEqual({ type: 'move', by: [0, 9_525] });
  });

  it('turns with Alt by 15 degrees, with Shift by one', () => {
    expect(commandFor(press('ArrowLeft', alt), false)).toEqual({ type: 'rotate', by: -900_000 });
    expect(commandFor(press('ArrowRight', { ...alt, ...shift }), false)).toEqual({ type: 'rotate', by: 60_000 });
    expect(commandFor(press('ArrowUp', alt), false)).toBeNull();
  });

  it('walks, edits and goes up', () => {
    expect(commandFor(press('Tab'), false)).toEqual({ type: 'next', step: 1 });
    expect(commandFor(press('Tab', shift), false)).toEqual({ type: 'next', step: -1 });
    expect(commandFor(press('Enter'), false)).toEqual({ type: 'edit', typed: false });
    expect(commandFor(press('q'), false)).toEqual({ type: 'edit', typed: true });
    expect(commandFor(press('É', shift), false)).toEqual({ type: 'edit', typed: true });
    expect(commandFor(press(' '), false)).toBeNull();
    expect(commandFor(press('F2'), false)).toBeNull();
    expect(commandFor(press('Escape'), false)).toEqual({ type: 'escape' });
  });

  it('removes, duplicates, selects all, orders, groups and undoes', () => {
    const table: [KeyPress, EditCommand][] = [
      [press('Delete'), 'remove'],
      [press('Backspace'), 'remove'],
      [press('d', ctrl), 'duplicate'],
      [press('a', ctrl), 'selectAll'],
      [press('ArrowUp', ctrl), 'forward'],
      [press('ArrowDown', ctrl), 'backward'],
      [press('ArrowUp', { ...ctrl, ...shift }), 'front'],
      [press('ArrowDown', { ...ctrl, ...shift }), 'back'],
      [press('g', { ...ctrl, ...alt }), 'group'],
      [press('G', { ...ctrl, ...alt, ...shift }), 'ungroup'],
      [press('z', ctrl), 'undo'],
      [press('Z', { ...ctrl, ...shift }), 'redo'],
      [press('y', ctrl), 'redo'],
    ];
    for (const [event, name] of table) expect([event.key, commandFor(event, false)]).toEqual([event.key, command(name)]);
  });

  it('takes Cmd for Ctrl on a Mac', () => {
    expect(commandFor(press('z', { metaKey: true }), true)).toEqual(command('undo'));
    expect(commandFor(press('©', { metaKey: true, altKey: true, code: 'KeyG' }), true)).toEqual(command('group'));
    expect(commandFor(press('z', ctrl), true)).toBeNull();
    expect(commandFor(press('z', { metaKey: true }), false)).toBeNull();
    expect(commandFor(press('ArrowLeft', { metaKey: true }), false)).toBeNull();
  });

  it('leaves other shortcuts to the browser', () => {
    for (const event of [press('c', ctrl), press('v', ctrl), press('x', ctrl), press('r', ctrl), press('Tab', ctrl), press('f', alt), press('Enter', ctrl), press('ArrowLeft', ctrl)])
      expect([event.key, commandFor(event, false)]).toEqual([event.key, null]);
  });

  it('takes nothing while an input method composes', () => {
    expect(commandFor(press('Enter', { isComposing: true }), false)).toBeNull();
    expect(commandFor(press('a', { keyCode: 229 }), false)).toBeNull();
  });

  it('opens a text for a dead key or an input method, which composes into it', () => {
    const typed = { type: 'edit' as const, typed: true };
    expect(commandFor(press('Dead'), false)).toEqual(typed);
    expect(commandFor(press('Dead', shift), true)).toEqual(typed);
    expect(commandFor(press('Process', { keyCode: 229 }), false)).toEqual(typed);
    // AltGr says Ctrl and Alt where it is read, and writes a character.
    expect(commandFor(press('Dead', { ...ctrl, ...alt, getModifierState: (name: string) => name === 'AltGraph' }), false)).toEqual(typed);
    for (const held of [ctrl, alt, { metaKey: true }]) {
      expect(commandFor(press('Dead', held), false)).toBeNull();
      expect(commandFor(press('Process', { ...held, keyCode: 229 }), false)).toBeNull();
    }
  });

  it('takes nothing from a text field', () => {
    const { container } = render(
      <>
        <input />
        <textarea />
        <div contentEditable suppressContentEditableWarning>
          <span />
        </div>
        <button type="button" />
      </>,
    );
    for (const target of container.querySelectorAll('input, textarea, div, span'))
      expect(commandFor(press('Backspace', { target }), false)).toBeNull();
    expect(commandFor(press('Backspace', { target: container.querySelector('button') }), false)).toEqual(command('remove'));
  });
});
