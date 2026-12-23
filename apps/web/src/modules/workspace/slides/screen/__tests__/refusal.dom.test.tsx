import { describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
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

  it('is said for a text that gets too long for one box', async () => {
    const view = await mount();
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
    const field = view.find('[data-notes] .ProseMirror');
    await act(async () => void fireEvent.paste(field, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'a'.repeat(40_000) : ''), types: ['text/plain'], files: [], items: [] } }));
    await view.settle();
    expect(view.getByRole('status').textContent).toBe(REFUSALS.length);
  });
});
