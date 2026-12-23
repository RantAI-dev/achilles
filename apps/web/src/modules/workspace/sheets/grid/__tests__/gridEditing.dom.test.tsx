import { describe, expect, it } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { key, mount, type } from './harness';

describe('F2 while pointing', () => {
  it('gives the arrows to the caret, and F2 again gives them back', () => {
    const h = mount();
    type(h.textarea, '=');
    h.controls.set({ pointing: true });
    key(h.textarea, 'ArrowDown');
    expect(h.calls('point')).toHaveLength(1);

    key(h.textarea, 'F2');
    // Not prevented: the textarea moves its caret.
    expect(fireEvent.keyDown(h.textarea, { key: 'ArrowLeft' })).toBe(true);
    expect(h.calls('point')).toHaveLength(1);
    expect(h.calls('commit')).toHaveLength(0);

    key(h.textarea, 'F2');
    key(h.textarea, 'ArrowDown');
    // From the cell being edited again, not from where the last reference stood.
    expect(h.calls('point').at(-1)).toEqual([{ top: 3, left: 2, bottom: 3, right: 2 }, true]);
  });

  it('forgets the choice with the edit', () => {
    const h = mount();
    type(h.textarea, '=');
    h.controls.set({ pointing: true });
    key(h.textarea, 'F2');
    key(h.textarea, 'Escape');
    type(h.textarea, '=');
    key(h.textarea, 'ArrowDown');
    expect(h.calls('point')).toHaveLength(1);
  });
});
