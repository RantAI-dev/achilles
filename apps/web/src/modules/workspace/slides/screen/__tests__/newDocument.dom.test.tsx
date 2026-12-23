import { describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import type * as Y from 'yjs';
import * as deckModels from '../../model/createDeckModel';
import { TEXT_ORIGIN } from '../../text/textSteps';
import { mount, room, slideIds, slidesOf } from './support';

const at = (x: number) => ({ clientX: x, clientY: 300, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' });
const sent = (view: Awaited<ReturnType<typeof mount>>) => view.h.room.last().updates().length;

describe('a document that replaces the one on screen', () => {
  it('is shown, and a drag and an open text end without a write', async () => {
    const view = await mount(room((model) => (slidesOf(2)(model), void model.actions.addShape('s1', 'rect', [952_500, 2_381_250, 1_905_000, 952_500]))));
    const kept = view.h.room.snapshot();
    fireEvent.click(view.options()[0]);
    view.key('Enter');
    await view.settle();
    expect(view.options()).toHaveLength(3);
    fireEvent.click(view.options()[0]);
    const app = view.app();
    await act(async () => {
      fireEvent.pointerDown(app, at(150));
      fireEvent.pointerMove(app, at(250));
    });
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
    await act(async () => view.h.room.restore(kept));
    await view.settle(1500);
    fireEvent.pointerUp(app, at(250));
    await view.settle();
    expect(view.options()).toHaveLength(2);
    expect(view.find('.ProseMirror') === null).toBe(true);
    expect([sent(view), slideIds(view.h).length]).toStrictEqual([0, 2]);
  });

  it('gets a model of its own: the old one is destroyed, and undo writes nothing to the old document', async () => {
    const made: { doc: Y.Doc; destroyed: boolean }[] = [];
    const real = deckModels.createDeckModel;
    const spy = spyOn(deckModels, 'createDeckModel').mockImplementation((doc, options) => {
      const model = real(doc, options);
      // The screen's own, and not those the test reads with.
      if (options.textOrigin === TEXT_ORIGIN) {
        const entry = { doc, destroyed: false };
        const destroy = model.destroy;
        model.destroy = () => ((entry.destroyed = true), destroy());
        made.push(entry);
      }
      return model;
    });
    try {
      const view = await mount(room(slidesOf(2)));
      fireEvent.click(view.options()[0]);
      view.key('Enter');
      await view.settle();
      await act(async () => view.h.room.restore(view.h.room.snapshot()));
      await view.settle(1500);
      expect(made.map((entry) => entry.destroyed)).toStrictEqual([true, false]);
      let written = 0;
      made[0].doc.on('update', () => (written += 1));
      view.key('z', { ctrlKey: true }, view.options()[0]);
      await view.settle();
      expect([written, sent(view), view.options().length]).toStrictEqual([0, 0, 3]);
    } finally {
      spy.mockRestore();
    }
  });

  it('ends a running show', async () => {
    const view = await mount(room(slidesOf(2)));
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Present' })));
    expect(document.querySelector('[data-say]') === null).toBe(false);
    await act(async () => view.h.room.restore(view.h.room.snapshot()));
    await view.settle(1500);
    expect(document.querySelector('[data-say]') === null).toBe(true);
    expect(sent(view)).toBe(0);
  });
});
