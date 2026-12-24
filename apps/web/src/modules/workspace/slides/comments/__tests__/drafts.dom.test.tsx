// The words of a new comment belong to the place they were written for.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { other } from '../../screen/__tests__/support';
import { cards, composer, field, listed, ON_BOX, openCommented, press, resetDemo, root, send, settle, shortcut, stored, thread } from './support';

const { matchMedia } = window;
afterEach(() => {
  window.matchMedia = matchMedia;
  resetDemo();
});
const narrow = () => {
  window.matchMedia = ((query: string) => ({ matches: query === '(width < 64rem)', addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
};

const click = async (element: Element) => {
  await act(async () => void fireEvent.click(element));
};
const app = () => root()!.querySelector<HTMLElement>('[role="application"]')!;
const button = (name: string) => screen.getByRole('button', { name });
const comment = () => click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Comment' }));
const slide = (number: number) => click(root()!.querySelectorAll('[role="option"]')[number - 1]!);
const type = (value: string) => act(() => void fireEvent.change(field(), { target: { value } }));
const where = () => composer()!.querySelector('[data-where]')!.textContent;
const unsent = () => [...document.querySelectorAll<HTMLElement>('[data-unsent]')].map((entry) => entry.textContent);
const openSlide = () => root()!.querySelector('[role="option"][aria-current="true"]')!.getAttribute('aria-label')!.split(',')[0];

describe('a comment not yet sent', () => {
  it('is away on another slide, and is there again with its words, the focus staying where it was', async () => {
    await openCommented();
    await comment();
    await type('For slide one');
    await slide(2);
    expect(composer() === null).toBe(true);
    await slide(1);
    expect([where(), field().value]).toStrictEqual(['Slide 1', 'For slide one']);
    expect(document.activeElement === field()).toBe(false);
  }, 20000);

  it('is never sent to another place: Comment there opens an empty form, and the panel keeps the first', async () => {
    const doc = await openCommented();
    await comment();
    await type('For slide one');
    await slide(2);
    await comment();
    expect([where(), field().value]).toStrictEqual(['Slide 2', '']);
    await type('For slide two');
    expect(unsent()).toStrictEqual(['Not sent: Slide 1For slide one']);
    await send(doc, 'For slide two');
    expect((await stored()).map((each) => [each.anchor.pageId, each.rootComment.body])).toStrictEqual([[doc.ids.second, 'For slide two']]);
    await click(document.querySelector('[data-unsent]')!);
    await settle(doc);
    expect([openSlide(), where(), field().value]).toStrictEqual(['Slide 1', 'Slide 1', 'For slide one']);
    expect(document.activeElement === field()).toBe(true);
    expect(unsent()).toStrictEqual([]);
  }, 30000);

  it('keeps an object apart from its slide, and opens from the sheet at its object', async () => {
    narrow();
    const doc = await openCommented();
    press(...ON_BOX, app());
    await comment();
    await type('About the box');
    press(900, 600, app());
    await comment();
    expect([where(), field().value]).toStrictEqual(['Slide 1', '']);
    await slide(2);
    await click(button('Side panel'));
    expect(unsent()).toStrictEqual(['Not sent: Text box on slide 1About the box']);
    await click(document.querySelector('[data-unsent]')!);
    await settle(doc);
    expect([openSlide(), where(), field().value]).toStrictEqual(['Slide 1', 'Text box on slide 1', 'About the box']);
    expect(root()!.querySelector(`button[data-id="${doc.ids.box}"]`)!.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement === field()).toBe(true);
  }, 30000);

  it('is closed and forgotten when it has no words', async () => {
    await openCommented();
    await comment();
    await slide(2);
    await slide(1);
    expect([composer() === null, unsent()]).toStrictEqual([true, []]);
  }, 20000);

  it('stays in sight when its object goes, cannot be sent, and can be given up', async () => {
    const doc = await openCommented();
    press(...ON_BOX, app());
    await comment();
    await type('Too late');
    await slide(2);
    const bea = await other(doc.h);
    await bea.does((model) => void model.actions.remove('s1', [doc.ids.box]));
    await settle(doc);
    expect([where(), field().value]).toStrictEqual(['Object on slide 1', 'Too late']);
    const submit = within(composer()!).getByRole('button', { name: 'Comment' });
    expect(submit.hasAttribute('disabled')).toBe(true);
    await act(async () => void fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true }));
    await settle(doc);
    expect(await stored()).toStrictEqual([]);
    await click(within(composer()!).getByRole('button', { name: 'Cancel' }));
    expect([composer() === null, unsent()]).toStrictEqual([true, []]);
  }, 30000);
});

describe('Ctrl+Alt+M', () => {
  it('leaves the person in a comment field, and a letter typed with AltGr alone', async () => {
    const doc = await openCommented();
    await thread(doc, 's1', null, 'First');
    await click(cards()[0].querySelector('[aria-label^="Show"]')!);
    const reply = within(cards()[0]).getByRole<HTMLTextAreaElement>('textbox', { name: 'Reply' });
    reply.focus();
    shortcut(reply);
    expect([composer() === null, document.activeElement === reply]).toStrictEqual([true, true]);
    const strip = root()!.querySelector('[role="listbox"]')!;
    shortcut(strip, { altGraph: true });
    expect(composer() === null).toBe(true);
    shortcut(strip);
    expect(composer() === null).toBe(false);
    expect(listed()).toStrictEqual(['First']);
  }, 20000);
});
