// Writing a new comment: what it goes on, who may choose that, and the form.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { ApiError } from '../../../../../api/errors';
import { PHONE_QUERY } from '../../../../../lib/phone';
import {
  ALEX_ID,
  BESIDE_BOX,
  composer,
  field,
  listed,
  ON_BOX,
  openCommented,
  press,
  resetDemo,
  root,
  send,
  served,
  settle,
  shortcut,
  stored,
} from './support';

const { matchMedia } = window;
afterEach(() => {
  window.matchMedia = matchMedia;
  resetDemo();
});
const match = (held: string) => {
  window.matchMedia = ((query: string) => ({ matches: query === held, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
};

const reader = { before: (h: { room: { setRole(user: string, role: 'commenter'): void } }) => h.room.setRole(ALEX_ID, 'commenter') };
const button = () => screen.getByRole('button', { name: 'Comment' });
const open = () => act(() => void fireEvent.click(button()));
const slideApp = () => root()!.querySelector<HTMLElement>('[role="application"]')!;

describe('a new comment', () => {
  it('goes on the object a commenter chose, with its words, and is listed', async () => {
    const doc = await openCommented(reader);
    press(...ON_BOX);
    open();
    expect(composer()!.textContent).toContain('Text box on slide 1');
    await send(doc, 'Which quarter?');
    const [thread] = await stored();
    expect([thread.anchor, thread.quotedText, thread.rootComment.body]).toStrictEqual([
      { pageId: 's1', elementId: doc.ids.box },
      'Numbers for the board',
      'Which quarter?',
    ]);
    expect(composer() === null).toBe(true);
    expect(listed()).toStrictEqual(['Which quarter?']);
  }, 20000);

  it('leaves the deck as it was, whatever a commenter does with the chosen object', async () => {
    const doc = await openCommented(reader);
    const before = served(doc.h, (model) => model.page('s1')!.elements);
    press(...ON_BOX);
    const chosen = () => root()!.querySelector(`button[data-id="${doc.ids.box}"]`)!;
    expect(chosen().getAttribute('aria-pressed')).toBe('true');
    act(() => void fireEvent.keyDown(chosen(), { key: 'ArrowRight' }));
    act(() => void fireEvent.keyDown(chosen(), { key: 'Delete' }));
    await act(async () => void fireEvent.doubleClick(slideApp(), { clientX: ON_BOX[0], clientY: ON_BOX[1] }));
    await settle(doc);
    expect(served(doc.h, (model) => model.page('s1')!.elements)).toStrictEqual(before);
    expect(root()!.querySelector('[data-text-layer]') === null).toBe(true);
    press(...BESIDE_BOX);
    expect(chosen().getAttribute('aria-pressed')).toBe('false');
  }, 20000);

  it('goes on the slide with Ctrl+Alt+M when nothing is chosen, without a quote where there is no title', async () => {
    const doc = await openCommented(reader);
    shortcut();
    expect(composer()!.querySelector('[data-where]')!.textContent).toBe('Slide 1');
    await send(doc, 'Too empty');
    const [thread] = await stored();
    expect([thread.anchor, thread.quotedText]).toStrictEqual([{ pageId: 's1', elementId: null }, null]);
  }, 20000);

  it('goes on the box whose text is open, and the focus goes back to that text', async () => {
    const doc = await openCommented();
    const box = root()!.querySelector<HTMLElement>(`button[data-id="${doc.ids.box}"]`)!;
    act(() => void fireEvent.click(box));
    await act(async () => void fireEvent.keyDown(box, { key: 'Enter' }));
    await settle(doc);
    const text = () => root()!.querySelector<HTMLElement>('[data-text-layer] .ProseMirror')!;
    shortcut(text());
    expect(composer()!.querySelector('[data-where]')!.textContent).toBe('Text box on slide 1');
    expect(document.activeElement === field()).toBe(true);
    act(() => void fireEvent.keyDown(field(), { key: 'Escape' }));
    expect(composer() === null).toBe(true);
    expect(document.activeElement === text()).toBe(true);
  }, 20000);

  it('is closed by Escape only while nothing is typed, and Cancel gives the words up', async () => {
    await openCommented();
    open();
    expect(document.activeElement === field()).toBe(true);
    act(() => void fireEvent.change(field(), { target: { value: 'Half a thought' } }));
    act(() => void fireEvent.keyDown(field(), { key: 'Escape' }));
    expect(field().value).toBe('Half a thought');
    act(() => void fireEvent.click(within(composer()!).getByRole('button', { name: 'Cancel' })));
    expect(composer() === null).toBe(true);
    expect(document.activeElement === slideApp()).toBe(true);
    open();
    expect(field().value).toBe('');
  }, 20000);

  it('says that the deck is in the trash, and keeps the words', async () => {
    const doc = await openCommented({
      script: (req, pass) =>
        req.method === 'POST' ? Promise.reject(new ApiError({ status: 409, code: 'asset_trashed', message: 'no' })) : pass(),
    });
    open();
    await send(doc, 'Keep me');
    expect(within(composer()!).getByRole('alert').textContent).toContain('This deck is in the trash.');
    expect(field().value).toBe('Keep me');
  }, 20000);

  it('is written in a sheet on a phone, and goes on the slide', async () => {
    match(PHONE_QUERY);
    const doc = await openCommented();
    open();
    await send(doc, 'From the phone');
    expect((await stored())[0].anchor).toStrictEqual({ pageId: 's1', elementId: null });
    expect(composer() === null).toBe(true);
  }, 20000);

  it('leaves the person at the slide when the sheet of threads closes', async () => {
    match('(width < 64rem)');
    const doc = await openCommented();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Side panel' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close dialog' })));
    await settle(doc);
    // On the stage, or on the first thing that can be reached in it.
    expect(slideApp().contains(document.activeElement)).toBe(true);
  }, 20000);
});
