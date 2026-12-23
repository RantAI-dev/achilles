import React from 'react';
import { describe, expect, it } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import { usePanelFocus } from '../usePanelFocus';

let ask: (key: string) => void = () => undefined;

const Harness: React.FC = () => {
  const [root, focus] = usePanelFocus();
  ask = focus;
  return (
    <div ref={root}>
      <button type="button">The dialog</button>
      <button type="button" data-focus="message">
        The message
      </button>
    </div>
  );
};

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe('usePanelFocus', () => {
  it('keeps its target when a dialog takes lost focus back a frame later', async () => {
    render(<Harness />);
    const dialog = screen.getByRole('button', { name: 'The dialog' });
    // What Base UI does after the focused field is removed: it focuses the popup in the next frame.
    requestAnimationFrame(() => dialog.focus());

    act(() => ask('message'));
    await act(async () => {
      await nextFrame();
    });

    expect(document.activeElement === screen.getByRole('button', { name: 'The message' })).toBe(true);
  });
});
