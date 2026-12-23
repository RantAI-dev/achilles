import { act, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import { mount, other, room, slideIds, slidesOf } from './support';

describe('a deck with nothing in it', () => {
  it('shows the seed and writes it only with the first change', async () => {
    const h = room();
    const view = await mount(h);
    expect(view.options()).toHaveLength(1);
    view.key('F5', {}, view.options()[0]);
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    expect(h.room.doc.store.clients.size).toBe(0);
    fireEvent.click(view.options()[0]);
    view.key('Enter', {}, view.options()[0]);
    await view.settle();
    expect(slideIds(h)).toHaveLength(2);
    expect(view.open()).toBe(2);
  });

  it('says that there are no slides when the last one goes, with a button for one', async () => {
    const h = room(slidesOf(1));
    const view = await mount(h);
    const bea = await other(h);
    await bea.does((model) => model.actions.deleteSlides(['s1']));
    expect(view.getByText('This deck has no slides.')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Add a slide' }));
    await view.settle();
    expect(view.open()).toBe(1);
    expect(slideIds(h)).toHaveLength(1);
  });
});
