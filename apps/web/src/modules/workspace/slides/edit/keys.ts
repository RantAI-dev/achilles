/* The keys of the slide editor, as Google Slides has them. */
import { EMU_PER_PX } from '../stage/units';
import type { Point } from './geometry';

export type EditCommand =
  | 'remove'
  | 'duplicate'
  | 'selectAll'
  | 'forward'
  | 'backward'
  | 'front'
  | 'back'
  | 'group'
  | 'ungroup'
  | 'undo'
  | 'redo';

export type KeyAction =
  | { type: 'command'; command: EditCommand }
  | { type: 'move'; by: Point }
  | { type: 'rotate'; by: number }
  | { type: 'next'; step: 1 | -1 }
  /** `typed` when a character began it, which the editor should still get. */
  | { type: 'edit'; typed: boolean }
  | { type: 'escape' };

export type KeyPress = Pick<KeyboardEvent, 'key' | 'code' | 'keyCode' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'target'> &
  Partial<Pick<KeyboardEvent, 'getModifierState'>>;

const DEGREE = 60_000;
const ARROWS: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const TEXT_FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

const command = (name: EditCommand): KeyAction => ({ type: 'command', command: name });

function withMod(key: string, code: string, shift: boolean, alt: boolean): KeyAction | null {
  if (alt) return code === 'KeyG' || key === 'g' ? command(shift ? 'ungroup' : 'group') : null;
  if (key === 'ArrowUp') return command(shift ? 'front' : 'forward');
  if (key === 'ArrowDown') return command(shift ? 'back' : 'backward');
  if (key === 'z') return command(shift ? 'redo' : 'undo');
  if (shift) return null;
  if (key === 'd') return command('duplicate');
  if (key === 'a') return command('selectAll');
  return key === 'y' ? command('redo') : null;
}

/**
 * A dead key or an input method: the browser composes what follows into whatever has the focus, so a
 * text has to open for it, and the key is left alone.
 */
export function composes(event: KeyPress): boolean {
  if (event.key !== 'Dead' && event.key !== 'Process') return false;
  // AltGr reads as Ctrl and Alt on some systems, and writes characters.
  return !!event.getModifierState?.('AltGraph') || !(event.ctrlKey || event.metaKey || event.altKey);
}

/** What a key press asks for, or `null` when it is not the editor's to take. */
export function commandFor(event: KeyPress, mac: boolean): KeyAction | null {
  const { key, code, shiftKey: shift, altKey: alt, ctrlKey, metaKey } = event;
  if ((event.target as Partial<Element> | null)?.closest?.(TEXT_FIELD)) return null;
  if (composes(event)) return { type: 'edit', typed: true };
  if (event.isComposing || event.keyCode === 229) return null;
  // The other of Ctrl and Cmd belongs to the system.
  if (mac ? ctrlKey : metaKey) return null;
  if (mac ? metaKey : ctrlKey) return withMod(key.length === 1 ? key.toLowerCase() : key, code, shift, alt);

  const arrow = ARROWS[key];
  if (arrow && alt) return arrow[0] ? { type: 'rotate', by: arrow[0] * (shift ? 1 : 15) * DEGREE } : null;
  if (alt) return null;
  if (arrow) {
    const step = (shift ? 10 : 1) * EMU_PER_PX;
    return { type: 'move', by: [arrow[0] * step, arrow[1] * step] };
  }
  if (key === 'Tab') return { type: 'next', step: shift ? -1 : 1 };
  if (key === 'Enter') return { type: 'edit', typed: false };
  if (key === 'Escape') return { type: 'escape' };
  if (key === 'Delete' || key === 'Backspace') return command('remove');
  // One character, also one outside the basic plane; the names of other keys are longer.
  return [...key].length === 1 && key !== ' ' ? { type: 'edit', typed: true } : null;
}
