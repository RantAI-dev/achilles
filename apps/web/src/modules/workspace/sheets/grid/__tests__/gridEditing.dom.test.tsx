import { describe, expect, it } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { selectCell } from '../selection';
import { at, click, drag, key, mount, type, type Harness } from './harness';

const IDLE = '\u200B';

/** An input event of an input method: the whole value as it now stands. */
const compose = (element: HTMLTextAreaElement, value: string) =>
  fireEvent.input(element, { target: { value }, isComposing: true, inputType: 'insertCompositionText' });

/** Chrome's last `input` comes before `compositionend`, Safari's after it. */
const ends = {
  Chrome: (element: HTMLTextAreaElement, value: string) => {
    compose(element, value);
    fireEvent.compositionEnd(element);
  },
  Safari: (element: HTMLTextAreaElement, value: string) => {
    element.value = value;
    fireEvent.compositionEnd(element);
    fireEvent.input(element, { inputType: 'insertFromComposition' });
  },
};

/** A key as the browser types it: it replaces what the textarea has selected. */
function typeKey(element: HTMLTextAreaElement, char: string) {
  key(element, char);
  const { value, selectionStart, selectionEnd } = element;
  type(element, value.slice(0, selectionStart) + char + value.slice(selectionEnd));
}

const elsewhere = () => selectCell([], { row: 5, col: 3 });
const newEditAt = (h: Harness, text: string) => expect(h.calls('start').at(-1)).toEqual([{ row: 5, col: 3 }, text]);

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

describe('a composition whose edit ends under it', () => {
  for (const [browser, end] of Object.entries(ends)) {
    it(`is thrown away when the parent ends the edit (${browser})`, () => {
      const h = mount();
      fireEvent.compositionStart(h.textarea);
      compose(h.textarea, 'k');
      h.controls.set({ edit: null, selection: elsewhere() });
      compose(h.textarea, 'ka');
      end(h.textarea, 'か');

      expect(h.calls('start')).toHaveLength(1);
      expect(h.calls('text').at(-1)).toEqual(['k']);
      expect(h.edit()).toBeNull();
      typeKey(h.textarea, 'a');
      newEditAt(h, 'a');
    });

    it(`is committed once where it was typed when a press commits it (${browser})`, () => {
      const h = mount();
      type(h.textarea, '=');
      fireEvent.compositionStart(h.textarea);
      compose(h.textarea, '=か');
      click(h.canvas, at(5, 3));
      expect(h.calls('commit')).toEqual([['stay']]);
      expect(h.calls('text').at(-1)).toEqual(['=か']);
      compose(h.textarea, '=かん');
      end(h.textarea, '=感');

      expect(h.calls('commit')).toHaveLength(1);
      expect(h.calls('start')).toHaveLength(1);
      expect(h.calls('text').at(-1)).toEqual(['=か']);
      expect(h.textarea.value).toBe(IDLE);
      typeKey(h.textarea, 'a');
      newEditAt(h, 'a');
    });

    it(`does not let the Enter that confirmed it move on (${browser})`, () => {
      const h = mount();
      fireEvent.compositionStart(h.textarea);
      compose(h.textarea, 'k');
      h.controls.set({ edit: null });
      end(h.textarea, 'か');
      key(h.textarea, 'Enter');
      expect(h.calls('select')).toHaveLength(0);
    });
  }

  it('makes the input method let go, so that what comes next is new', () => {
    const h = mount();
    h.textarea.focus();
    fireEvent.compositionStart(h.textarea);
    compose(h.textarea, 'k');
    let blurred = 0;
    h.textarea.addEventListener('blur', () => blurred++);
    h.controls.set({ edit: null, selection: elsewhere() });
    expect(blurred).toBe(1);
    expect(document.activeElement).toBe(h.textarea);
  });

  it('leaves a next composition to start afresh', () => {
    const h = mount();
    fireEvent.compositionStart(h.textarea);
    compose(h.textarea, 'k');
    h.controls.set({ edit: null, selection: elsewhere() });
    ends.Chrome(h.textarea, 'か');
    fireEvent.compositionStart(h.textarea);
    newEditAt(h, '');
    compose(h.textarea, 'n');
    expect(h.calls('text').at(-1)).toEqual(['n']);
  });

  it('is not waited for once a key that is not its own arrives', () => {
    const h = mount();
    fireEvent.compositionStart(h.textarea);
    compose(h.textarea, 'k');
    h.controls.set({ edit: null, selection: elsewhere() });
    // The browser dropped the composition without saying so.
    typeKey(h.textarea, 'a');
    newEditAt(h, 'a');
  });
});

describe('a rewrite by the parent during a composition', () => {
  it('leaves the other copy of the composed letter alone', () => {
    const h = mount();
    type(h.textarea, 'ab');
    h.textarea.setSelectionRange(0, 0);
    fireEvent.compositionStart(h.textarea);
    compose(h.textarea, 'aab');
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: 'aXb', from: 'cell' } });
    fireEvent.compositionEnd(h.textarea);
    expect(h.textarea.value).toBe('aXb');
    expect(h.edit()?.text).toBe('aXb');
  });

  it('keeps the composition in its place through two rewrites and further typing', () => {
    const h = mount();
    type(h.textarea, '=A1+');
    fireEvent.compositionStart(h.textarea);
    compose(h.textarea, '=A1+か');
    const rewrite = (text: string) => h.controls.set({ edit: { at: { row: 2, col: 2 }, text, from: 'cell' } });
    rewrite('=A2+か');
    compose(h.textarea, '=A1+かん');
    expect(h.edit()?.text).toBe('=A2+かん');
    rewrite('=A30+かん');
    fireEvent.compositionEnd(h.textarea);
    expect(h.textarea.value).toBe('=A30+かん');
    expect(h.edit()?.text).toBe('=A30+かん');
  });
});

describe('a drag of a header edge during an edit', () => {
  it('leaves the edit open and the focus in the formula bar', () => {
    const h = mount();
    const bar = document.body.appendChild(document.createElement('input'));
    bar.focus();
    h.controls.set({ edit: { at: { row: 2, col: 2 }, text: '=1', from: 'bar' } });
    // The right edge of column B.
    drag(h.canvas, { clientX: 240, clientY: 12 }, { clientX: 270, clientY: 12 });

    expect(h.calls('resize')).toHaveLength(1);
    expect(h.calls('commit')).toHaveLength(0);
    expect(document.activeElement).toBe(bar);
    bar.remove();
  });
});
