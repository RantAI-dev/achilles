import { describe, expect, it } from 'bun:test';
import { isEnterToSend } from '../enterToSend';

const key = (key: string, opts: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {}) => ({
  key,
  shiftKey: opts.shiftKey ?? false,
  nativeEvent: { isComposing: opts.isComposing ?? false, keyCode: opts.keyCode ?? 13 },
});

describe('isEnterToSend', () => {
  it('sends on a plain Enter', () => {
    expect(isEnterToSend(key('Enter'))).toBe(true);
  });

  it('does not send while an IME is composing', () => {
    expect(isEnterToSend(key('Enter', { isComposing: true }))).toBe(false);
    expect(isEnterToSend(key('Enter', { keyCode: 229 }))).toBe(false);
  });

  it('leaves Shift+Enter and other keys alone', () => {
    expect(isEnterToSend(key('Enter', { shiftKey: true }))).toBe(false);
    expect(isEnterToSend(key('a', { keyCode: 65 }))).toBe(false);
  });
});
