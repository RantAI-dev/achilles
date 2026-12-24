// From a card to its place, and what a card says when its place is gone.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { other } from '../../screen/__tests__/support';
import { cards, listed, openCommented, resetDemo, root, served, settle, thread } from './support';

afterEach(() => resetDemo());

const openSlide = () => [...root()!.querySelectorAll('[role="option"]')].findIndex((option) => option.getAttribute('aria-current') === 'true') + 1;
const chosen = () => [...root()!.querySelectorAll<HTMLElement>('button[data-id][aria-pressed="true"]')].map((box) => box.dataset.id);
const choose = async (where: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: `Show ${where}` })));
};

describe('a chosen card', () => {
  it('goes to its slide and selects its object, closing an open text, and writes nothing', async () => {
    const doc = await openCommented();
    await thread(doc, doc.ids.second, doc.ids.far, 'This shape');
    const box = root()!.querySelector<HTMLElement>(`button[data-id="${doc.ids.box}"]`)!;
    act(() => void fireEvent.click(box));
    await act(async () => void fireEvent.keyDown(box, { key: 'Enter' }));
    await settle(doc);
    const before = served(doc.h, (model) => model.slides().map((slide) => model.page(slide.id)!.elements));
    await choose('Shape on slide 2');
    await settle(doc);
    expect([openSlide(), chosen()]).toStrictEqual([2, [doc.ids.far]]);
    expect(root()!.querySelector('[data-text-layer]') === null).toBe(true);
    expect(served(doc.h, (model) => model.slides().map((slide) => model.page(slide.id)!.elements))).toStrictEqual(before);
    expect(cards()[0].getAttribute('aria-current')).toBe('true');
  }, 20000);
});

describe('a thread whose target is gone', () => {
  it('stays last with its words, can be answered and resolved, goes nowhere, and finds its place again', async () => {
    const doc = await openCommented();
    await thread(doc, doc.ids.second, doc.ids.far, 'This shape');
    await thread(doc, doc.ids.second, null, 'This slide');
    const bea = await other(doc.h);
    await bea.does((model) => void model.actions.remove(doc.ids.second, [doc.ids.far]));
    await settle(doc);
    expect(listed()).toStrictEqual(['This slide', 'This shape']);
    expect(cards()[1].textContent).toContain('The object was removed');
    await choose('Object on slide 2');
    expect(openSlide()).toBe(1);
    const reply = within(cards()[1]).getByRole('textbox', { name: 'Reply' });
    act(() => void fireEvent.change(reply, { target: { value: 'Still here' } }));
    await act(async () => void fireEvent.click(within(cards()[1]).getByRole('button', { name: 'Reply' })));
    await settle(doc);
    expect(cards()[1].textContent).toContain('Still here');

    await bea.does((model) => void model.history.undo());
    await settle(doc);
    expect(cards()[1].textContent).not.toContain('was removed');
    await choose('Shape on slide 2');
    await settle(doc);
    expect([openSlide(), chosen()]).toStrictEqual([2, [doc.ids.far]]);

    await act(async () => void fireEvent.click(within(cards()[1]).getByRole('button', { name: 'Resolve' })));
    await settle(doc);
    expect(listed()).toStrictEqual(['This slide']);
  }, 30000);

  it('says that the slide was removed', async () => {
    const doc = await openCommented();
    await thread(doc, doc.ids.second, null, 'This slide');
    await thread(doc, 'sGone', null, 'Nobody knows');
    const bea = await other(doc.h);
    await bea.does((model) => void model.actions.deleteSlides([doc.ids.second]));
    await settle(doc);
    expect(cards().map((card) => card.textContent!.includes('The slide was removed'))).toStrictEqual([true, true]);
  }, 20000);

  it('is named so in a form that was open when its slide went', async () => {
    const doc = await openCommented();
    await act(async () => void fireEvent.click(root()!.querySelectorAll('[role="option"]')[1]));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Comment' })));
    const bea = await other(doc.h);
    await bea.does((model) => void model.actions.deleteSlides([doc.ids.second]));
    await settle(doc);
    expect(document.querySelector('[data-where]')!.textContent).toBe('Removed slide');
  }, 20000);
});
