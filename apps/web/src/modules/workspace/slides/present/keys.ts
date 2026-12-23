/* The keys of a running show. */
export type ShowKey = 'next' | 'back' | 'first' | 'last' | 'black' | 'white' | 'window' | 'end';

const KEYS: Record<string, ShowKey> = {
  ArrowRight: 'next',
  ArrowDown: 'next',
  ' ': 'next',
  Enter: 'next',
  PageDown: 'next',
  n: 'next',
  ArrowLeft: 'back',
  ArrowUp: 'back',
  Backspace: 'back',
  PageUp: 'back',
  p: 'back',
  Home: 'first',
  End: 'last',
  b: 'black',
  '.': 'black',
  w: 'white',
  ',': 'white',
  s: 'window',
  Escape: 'end',
};

/** For a row of buttons: a press would leave the focus on one, and Space would then repeat it instead of going on. */
export const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** Held with another key, so not a key press of their own. */
export const MODIFIERS = ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock'];

export const showKey = (key: string): ShowKey | undefined => KEYS[key.length === 1 ? key.toLowerCase() : key];
