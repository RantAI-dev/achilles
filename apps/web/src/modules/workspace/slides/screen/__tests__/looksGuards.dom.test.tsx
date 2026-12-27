// What the look tools say and do not do: a refusal, nothing to change, a slide that went meanwhile.
import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import type * as Y from 'yjs';
import { elementOf } from '../../model/__tests__/docOf';
import { REFUSALS } from '../messages';
import { boxes, mount, other, room, served, slideIds, slidesOf, viewOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const PX = 9_525;
const dialog = () => screen.queryByRole('dialog') === null;
const menu = () => screen.queryByRole('menu') === null;
const heard = (view: View) => view.find('[data-announce]').textContent;
const backgrounds = (view: View) => served(view.h, (model) => model.slides().map((slide) => model.page(slide.id)!.background));
const layouts = (view: View) => served(view.h, (model) => model.slides().map((slide) => slide.layout));
async function press(view: View, name: string | RegExp, role = 'button') {
  await act(async () => void fireEvent.click(screen.getByRole(role, { name })));
  await view.settle();
}
const openSlide = async (view: View, at: number) => {
  await act(async () => void fireEvent.click(view.options()[at]));
  await view.settle();
};
/** Bea takes away the slide Ada has open. */
async function gone(view: View, at: number) {
  const bea = await other(view.h);
  const id = slideIds(view.h)[at]!;
  await bea.does((model) => void model.actions.deleteSlides([id]));
  await view.settle();
}

describe('the look tools', () => {
  it('say a refusal on the screen', async () => {
    // A slide that can take no more: any layout with places of its own is over the limit.
    const h = room(slidesOf(2));
    const second = slideIds(h)[1]!;
    const elements = h.room.doc.getMap<Y.Map<unknown>>('pages').get(second)!.get('elements') as Y.Map<unknown>;
    h.room.doc.transact(() => {
      for (let at = 0; at < 499; at++) elements.set(`e${at}`, elementOf({ kind: 'shape', geom: 'rect', pos: `W${at + 1}1`, frame: [100 * PX, 100 * PX, 10 * PX, 10 * PX] }));
    });
    const view = await mount(h);
    await openSlide(view, 1);
    const before = layouts(view);
    await press(view, 'Layout');
    await press(view, 'Title and content', 'menuitemradio');
    expect([view.getByRole('status').textContent, heard(view), layouts(view)]).toStrictEqual([REFUSALS.pageElements, '', before]);
  });

  it('say so where there is nothing to change, and not that it is done', async () => {
    const view = await mount(room(slidesOf(3)));
    await press(view, 'Background');
    await press(view, 'Use for all slides');
    expect([heard(view), view.session.getSnapshot().unsent]).toStrictEqual(['No change', 0]);
    const id = await act(async () => {
      const ids: string[] = [];
      const bea = await other(view.h);
      await bea.does((model) => void ids.push(model.actions.addShape('s1', 'rect', [100 * PX, 100 * PX, 100 * PX, 100 * PX]) as string));
      return ids[0]!;
    });
    await view.settle();
    await act(async () => void fireEvent.click(view.box(id)));
    await press(view, 'Arrange');
    await press(view, 'Bring to front', 'menuitem');
    expect([heard(view), view.session.getSnapshot().unsent]).toStrictEqual(['No change', 0]);
  });

  it('say what was done where only a slide out of sight changed', async () => {
    const restore = viewOf(1);
    try {
      const view = await mount(room((model) => {
        slidesOf(3)(model);
        model.actions.setBackground([model.slides()[2]!.id], { type: 'solid', color: { c: 'accent1' } });
      }));
      await press(view, 'Background');
      await press(view, 'Use for all slides');
      expect(heard(view)).toBe('Background used for all slides');
    } finally {
      restore();
    }
  });

  it('close the background and layout menus when their slide goes, and write nothing', async () => {
    const view = await mount(room(slidesOf(3)));
    await openSlide(view, 1);
    await press(view, 'Background');
    const swatch = screen.getByRole('button', { name: 'Accent 2' });
    await gone(view, 1);
    expect(dialog()).toBe(true);
    await act(async () => void fireEvent.click(swatch));
    await press(view, 'Layout');
    const entry = screen.getByRole('menuitemradio', { name: 'Title only' });
    await gone(view, 1);
    expect(menu()).toBe(true);
    await act(async () => void fireEvent.click(entry));
    await view.settle();
    const after = [backgrounds(view).map((fill) => (fill.type === 'solid' ? fill.color.hex : fill.type)), layouts(view), view.session.getSnapshot().unsent];
    expect(after).toStrictEqual([['#ffffff'], ['l1'], 0]);
  });

  it('take the context menu away with the slide of its box', async () => {
    let id = '';
    const view = await mount(room((model) => {
      slidesOf(2)(model);
      id = model.actions.addShape(model.slides()[1]!.id, 'rect', [100 * PX, 100 * PX, 100 * PX, 100 * PX]) as string;
    }));
    await openSlide(view, 1);
    await act(async () => void fireEvent.contextMenu(view.box(id), { button: 2, clientX: 150, clientY: 150 }));
    await view.settle();
    const entry = screen.getByRole('menuitem', { name: 'Align left' });
    await gone(view, 1);
    expect(menu()).toBe(true);
    await act(async () => void fireEvent.click(entry));
    await view.settle();
    expect([slideIds(view.h), boxes(view.h).some((box) => box.id === id), view.session.getSnapshot().unsent]).toStrictEqual([['s1'], false, 0]);
  });
});
