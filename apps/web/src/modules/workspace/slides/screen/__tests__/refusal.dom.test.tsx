import { describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import * as Y from 'yjs';
import { REFUSALS } from '../messages';
import { mount, other, room, served, slideIds, slidesOf } from './support';

describe('what is refused', () => {
  it('is said in a line a screen reader hears, which then goes away', async () => {
    const view = await mount(room(slidesOf(500)));
    const later: (() => void)[] = [];
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
      ms === 6000 ? (later.push(run), 0) : real(run, ms)) as unknown as typeof setTimeout);
    try {
      fireEvent.click(view.options()[0]);
      view.key('Enter');
      expect(view.getByRole('status').textContent).toBe(REFUSALS.slides);
      act(() => later.forEach((run) => run()));
      expect(view.getByRole('status').textContent).toBe('');
      view.key('d', { ctrlKey: true });
      expect(view.getByRole('status').textContent).toBe(REFUSALS.slides);
    } finally {
      timers.mockRestore();
    }
    expect(slideIds(view.h)).toHaveLength(500);
  });

  it('is said for an undo that would take the deck over a limit', async () => {
    const view = await mount(room(slidesOf(500)));
    fireEvent.click(view.options()[1]);
    fireEvent.click(view.options()[2], { shiftKey: true });
    view.key('Delete');
    await view.settle();
    const bea = await other(view.h);
    await bea.does((model) => void model.actions.addSlide('s1'));
    await view.settle();
    fireEvent.click(view.getByRole('button', { name: 'Undo' }));
    await view.settle();
    expect(view.getByRole('status').textContent).toBe(REFUSALS.undo);
    expect(served(view.h, (model) => model.slides().length)).toBe(499);
  });

  it('is said for a step back or forward that fails, and the screen goes on', async () => {
    const view = await mount(room(slidesOf(2)));
    const { undo, redo } = Y.UndoManager.prototype;
    const said: (string | null)[] = [];
    const told = spyOn(console, 'error').mockImplementation(() => {});
    const failing = () => {
      throw new TypeError('collected');
    };
    try {
      for (const way of ['undo', 'redo'] as const) {
        fireEvent.click(view.options()[0]);
        view.key('d', { ctrlKey: true });
        if (way === 'redo') view.key('z', { ctrlKey: true });
        Y.UndoManager.prototype[way] = failing;
        view.key(way === 'undo' ? 'z' : 'y', { ctrlKey: true });
        Y.UndoManager.prototype.undo = undo;
        Y.UndoManager.prototype.redo = redo;
        said.push(view.getByRole('status').textContent);
      }
      expect(told).toHaveBeenCalledTimes(2);
    } finally {
      told.mockRestore();
      Object.assign(Y.UndoManager.prototype, { undo, redo });
    }
    expect(said).toStrictEqual(['This step could not be undone.', 'This step could not be redone.']);
    fireEvent.click(view.options()[0]);
    view.key('d', { ctrlKey: true });
    await view.settle();
    expect(slideIds(view.h).length).toBe(view.options().length);
  });

  it('is said for a text that gets too long for one box', async () => {
    const view = await mount();
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
    const field = view.find('[data-notes] .ProseMirror');
    await act(async () => void fireEvent.paste(field, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'a'.repeat(40_000) : ''), types: ['text/plain'], files: [], items: [] } }));
    await view.settle();
    expect(view.getByRole('status').textContent).toBe(REFUSALS.length);
  });
});
