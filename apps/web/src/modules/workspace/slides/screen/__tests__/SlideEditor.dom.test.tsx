import { act, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import type * as Y from 'yjs';
import { boxes, change, mount, other, room, slideIds, slidesOf, viewOf } from './support';

describe('the screen', () => {
  it('has the film strip, the slide of the seed and the notes', async () => {
    const restore = viewOf(10);
    const view = await mount();
    restore();
    expect(view.getByRole('listbox', { name: 'Slides' })).toBeTruthy();
    expect(view.open()).toBe(1);
    expect(view.options()[0].querySelector('[role="group"]')).not.toBeNull();
    expect(view.app().getAttribute('aria-label')).toBe('Boxes of Slide 1');
    expect(view.getByRole('region', { name: 'Speaker notes' })).toBeTruthy();
  });

  it('writes nothing for going through, choosing and selecting', async () => {
    const h = room();
    const view = await mount(h);
    fireEvent.click(view.options()[0]);
    view.click(500, 300);
    view.key('Tab', {}, view.app());
    view.key('End', {}, view.options()[0]);
    await view.settle();
    expect(h.room.doc.store.clients.size).toBe(0);
  });

  it('keeps the open slide by id, and opens the next live one when somebody deletes it', async () => {
    const h = room(slidesOf(4));
    const view = await mount(h);
    fireEvent.click(view.options()[2]);
    const [first, , third] = slideIds(h);
    const bea = await other(h);
    await bea.does((model) => model.actions.moveSlides([third], first));
    expect(view.open()).toBe(1);
    await bea.does((model) => model.actions.deleteSlides([third]));
    // The one that stood after it.
    expect(view.open()).toBe(1);
    expect(view.options()).toHaveLength(3);
    fireEvent.click(view.options()[2]);
    await bea.does((model) => model.actions.deleteSlides([slideIds(h)[2]]));
    expect(view.open()).toBe(2);
    expect(view.chosen()).toStrictEqual([2]);
  });

  it('keeps a selection only of boxes that are still there, and no focus passes to the next page', async () => {
    const h = room(slidesOf(1));
    change(h, (model) => model.actions.duplicateSlides(['s1']));
    const [first, second] = slideIds(h);
    // An imported deck has the same ids on many slides.
    const elements = (page: string) => (h.room.doc.getMap('pages').get(page) as Y.Map<unknown>).get('elements') as Y.Map<Y.Map<unknown>>;
    elements(second).set('title', elements(first).get('title')!.clone());
    const view = await mount(h);
    const [title] = boxes(h, first);
    expect(boxes(h, second).map((found) => found.id)).toContain(title.id);
    fireEvent.click(view.box(title.id));
    view.box(title.id).focus();
    const before = view.app();
    fireEvent.click(view.options()[1]);
    expect(view.app() === before).toBe(false);
    expect(view.box(title.id).getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement === view.box(title.id)).toBe(false);
  });

  it('removes, copies and undoes boxes by the keys, and an undone step shows its slide', async () => {
    const h = room(slidesOf(2));
    const view = await mount(h);
    const [title] = boxes(h);
    fireEvent.click(view.box(title.id));
    view.key('d', { ctrlKey: true }, view.box(title.id));
    await view.settle();
    expect(boxes(h)).toHaveLength(3);
    view.key('Delete', {}, view.app());
    await view.settle();
    expect(boxes(h)).toHaveLength(2);
    fireEvent.click(view.options()[1]);
    view.key('z', { ctrlKey: true }, view.options()[1]);
    await view.settle();
    expect(boxes(h)).toHaveLength(3);
    expect(view.open()).toBe(1);
    view.key('y', { ctrlKey: true }, view.options()[0]);
    await view.settle();
    expect(boxes(h)).toHaveLength(2);
  });

  it('leaves the undo keys to a field of another control', async () => {
    const view = await mount(room(slidesOf(2)));
    const field = document.createElement('input');
    view.options()[0].append(field);
    fireEvent.click(view.options()[0]);
    view.key('Enter', {}, view.options()[0]);
    view.key('z', { ctrlKey: true }, field);
    expect(view.options()).toHaveLength(3);
  });

  it('presents from the first slide with F5 and from the open one with Ctrl+Shift+F5, and comes back to the last shown', async () => {
    const h = room(slidesOf(3));
    const view = await mount(h);
    const said = () => document.querySelector('[data-say]')?.textContent;
    const show = async (name: string, init: KeyboardEventInit = {}) => {
      await act(async () => void fireEvent.keyDown(window, { key: name, ...init }));
    };
    fireEvent.click(view.options()[1]);
    view.key('F5', {}, view.options()[1]);
    expect(said()).toStartWith('Slide 1 of 3');
    await show('Escape');
    expect(view.open()).toBe(1);
    fireEvent.click(view.options()[1]);
    view.key('F5', { ctrlKey: true, shiftKey: true }, view.options()[1]);
    expect(said()).toStartWith('Slide 2 of 3');
    await show('ArrowRight');
    await show('Escape');
    expect(document.querySelector('[data-say]') === null).toBe(true);
    expect(view.open()).toBe(3);
    expect(h.room.live()[0].framesOf(2)).toHaveLength(0);
  });

  it('gives the focus back to the button the show was started from', async () => {
    const view = await mount();
    const button = view.getByRole('button', { name: 'Present from the first slide' });
    await act(async () => void fireEvent.click(button));
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    expect(document.activeElement === button).toBe(true);
  });

  // With a key there is no button to go back to, and an open text or the slide the focus was on is gone.
  for (const [name, from] of [
    ['the speaker notes', async (view: Awaited<ReturnType<typeof mount>>) => {
      await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Edit speaker notes' })));
      return view.find('[data-notes] .ProseMirror');
    }],
    ['the slide', async (view: Awaited<ReturnType<typeof mount>>) => view.app()],
    ['the list of slides', async (view: Awaited<ReturnType<typeof mount>>) => view.options()[0]],
  ] as const) {
    it(`keeps the focus on the screen after a show started by key in ${name}`, async () => {
      const view = await mount(room(slidesOf(3)));
      const field = await from(view);
      await act(async () => field.focus());
      await act(async () => void fireEvent.keyDown(field, { key: 'F5' }));
      await act(async () => void fireEvent.keyDown(window, { key: 'ArrowRight' }));
      await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
      await view.settle();
      expect(view.container.contains(document.activeElement)).toBe(true);
    });
  }

  it('zooms the slide, and copies a box that is dragged with Ctrl', async () => {
    const view = await mount(room((model) => void model.actions.addShape('s1', 'rect', [952_500, 952_500, 1_905_000, 952_500])));
    await act(async () => void fireEvent.click(view.getByRole('button', { name: /^Zoom/ })));
    await act(async () => void fireEvent.click([...document.querySelectorAll('[role="menuitemradio"]')].at(-1)!));
    expect(view.app().style.width).toBe('2560px');
    const before = boxes(view.h);
    const at = (x: number) => ({ clientX: x, clientY: 300, pointerId: 1, button: 0, buttons: 1, ctrlKey: true });
    await act(async () => {
      fireEvent.pointerDown(view.app(), at(300));
      fireEvent.pointerMove(view.app(), at(700));
    });
    await act(async () => void fireEvent.pointerUp(view.app(), at(700)));
    await view.settle();
    const made = boxes(view.h).slice(before.length);
    expect([boxes(view.h).slice(0, before.length), made.map((box) => box.frame[0])]).toStrictEqual([before, [952_500 + 200 * 9525]]);
  });

  it('has undo, redo and print in the toolbar', async () => {
    const view = await mount();
    const press = async (name: string) => {
      await act(async () => void fireEvent.click(view.getByRole('button', { name })));
      await view.settle();
    };
    await press('New slide');
    await press('Undo');
    expect(view.options()).toHaveLength(1);
    await press('Redo');
    expect(view.options()).toHaveLength(2);
    await press('Print');
    expect(document.querySelectorAll('[data-print-page]').length).toBeGreaterThan(0);
  });

  it('resizes and turns a box by its handles, each in one step of undo', async () => {
    let id = '';
    const view = await mount(room((model) => void (id = model.actions.addShape('s1', 'rect', [952_500, 952_500, 1_905_000, 952_500]) as string)));
    const rest = boxes(view.h);
    const at = ([clientX, clientY]: number[]) => ({ clientX, clientY, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' });
    fireEvent.click(view.box(id));
    for (const [handle, from, via, to] of [
      ['se', [300, 200], [350, 230], [400, 250]],
      ['turn', [200, 76], [260, 90], [300, 150]],
    ] as const) {
      await act(async () => {
        fireEvent.pointerDown(view.find(`[data-handle="${handle}"]`), at([...from]));
        fireEvent.pointerMove(view.app(), at([...via]));
      });
      await view.settle();
      await act(async () => {
        fireEvent.pointerMove(view.app(), at([...to]));
        fireEvent.pointerUp(view.app(), at([...to]));
      });
      await view.settle();
      const changed = boxes(view.h)[rest.length - 1];
      if (handle === 'se') expect(changed.frame).toStrictEqual([952_500, 952_500, 2_857_500, 1_428_750]);
      else expect(changed.rot).toBe(5_400_000);
      await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Undo' })));
      await view.settle();
      expect(boxes(view.h)).toStrictEqual(rest);
    }
  });

  it('prints with Ctrl+P while it has the focus', async () => {
    const view = await mount(room(slidesOf(2)));
    view.key('p', { ctrlKey: true }, view.options()[0]);
    await view.settle();
    expect(document.querySelectorAll('[data-print-page]').length).toBeGreaterThan(0);
  });
});
