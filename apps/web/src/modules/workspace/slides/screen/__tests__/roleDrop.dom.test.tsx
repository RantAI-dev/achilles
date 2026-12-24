import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { boxes, mount, room, slidesOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const at = (x: number) => ({ clientX: x, clientY: 300, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' });

describe('a right that is lost', () => {
  it('ends a drag unwritten, takes the toolbar and leaves looking, until it comes back', async () => {
    let box = '';
    const view = await mount(room((model) => (slidesOf(2)(model), void (box = model.actions.addShape('s1', 'rect', [952_500, 2_381_250, 1_905_000, 952_500]) as string))));
    const before = boxes(view.h);
    await act(async () => {
      fireEvent.pointerDown(view.app(), at(150));
      fireEvent.pointerMove(view.app(), at(250));
    });
    const app = view.app();
    // The server closes the socket, and the session opens the deck again as a reader.
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    fireEvent.pointerUp(app, at(250));
    await view.settle();
    expect(view.queryByRole('application') === null).toBe(true);
    expect(view.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide view');
    expect(view.box(box) === null).toBe(true);
    expect(boxes(view.h)).toStrictEqual(before);
    fireEvent.click(view.options()[1]);
    expect(view.open()).toBe(2);
    // A higher role is told at the next join.
    view.h.room.setRole('ada', 'editor');
    await act(async () => {
      view.h.room.drop();
      await view.h.advance(5_000);
    });
    await view.settle();
    expect(view.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide editing');
  });

  it('closes an open text and offers nothing that the server already has', async () => {
    const view = await mount();
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
    view.h.room.holdAcks();
    const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'Not yet saved' : ''), types: ['text/plain'], files: [], items: [] };
    await act(async () => void fireEvent.paste(view.find('[data-notes] .ProseMirror'), { clipboardData }));
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(view.find('.ProseMirror') === null).toBe(true);
    // Only the answer to the write was still to come: the notes hold the words.
    expect(view.find('[data-notes]').textContent).toBe('Not yet saved');
    expect(document.querySelector('[aria-label="The text you typed"]') === null).toBe(true);
  });

  // The items of a menu that is turned off do nothing, which is what holds here.
  for (const [name, lose] of [
    ['the right is taken', async (view: View) => void view.h.room.setRole('ada', 'viewer')],
    [
      'the deck stops being open live',
      async (view: View) => {
        view.h.room.limit = 'onAuth';
        view.h.room.drop();
        await view.h.advance(100_000);
      },
    ],
  ] as const) {
    it(`writes nothing from a slide menu that was open when ${name}`, async () => {
      const view = await mount(room(slidesOf(2)));
      await act(async () => void fireEvent.contextMenu(view.options()[1]));
      await view.settle();
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((one) => one.textContent === 'Delete')!;
      await act(async () => lose(view));
      await view.settle();
      expect(view.session.getSnapshot().editable).toBe(false);
      // The menu that is still up, else the item it had.
      const now = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((one) => one.textContent === 'Delete') ?? item;
      await act(async () => void fireEvent.click(now));
      await view.settle();
      expect([view.options().length, view.session.getSnapshot().unsent]).toStrictEqual([2, 0]);
    });
  }
});
