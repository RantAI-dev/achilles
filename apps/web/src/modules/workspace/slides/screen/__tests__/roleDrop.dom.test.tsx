import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { boxes, mount, room, slidesOf } from './support';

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
    // A role is told when the session joins, so the socket drops and it joins again.
    const rejoinAs = async (role: 'editor' | 'viewer') => {
      view.h.room.setRole('ada', role, { close: false });
      await act(async () => {
        view.h.room.drop();
        await view.h.advance(5_000);
      });
      await view.settle();
    };
    await rejoinAs('viewer');
    fireEvent.pointerUp(app, at(250));
    await view.settle();
    expect(view.queryByRole('application') === null).toBe(true);
    expect(view.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide view');
    expect(view.box(box) === null).toBe(true);
    expect(boxes(view.h)).toStrictEqual(before);
    fireEvent.click(view.options()[1]);
    expect(view.open()).toBe(2);
    await rejoinAs('editor');
    expect(view.getByRole('toolbar').getAttribute('aria-label')).toBe('Slide editing');
  });

  it('closes an open text and shows what was not saved', async () => {
    const view = await mount();
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
    view.h.room.holdAcks();
    const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'Not yet saved' : ''), types: ['text/plain'], files: [], items: [] };
    await act(async () => void fireEvent.paste(view.find('[data-notes] .ProseMirror'), { clipboardData }));
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(view.find('.ProseMirror') === null).toBe(true);
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="The text you typed"]')?.value).toBe('Not yet saved');
  });
});
