import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { SHAPE_NAMES } from '../../model/shapes';
import { EMU_PER_PX } from '../../stage/units';
import { boxes, mount, room, served, slideIds, slidesOf } from './support';

type View = Awaited<ReturnType<typeof mount>>;

/** By the pointer (`detail` 1) or by a key (`detail` 0). */
const press = async (view: View, name: string, detail = 1) => act(async () => void fireEvent.click(view.getByRole('button', { name }), { detail }));
const item = async (name: string, detail = 1) =>
  act(async () => void fireEvent.click(document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${name}"]`)!, { detail }));
const layer = (view: View) => view.find('[data-insert]');
const drag = async (view: View, from: [number, number], to: [number, number]) => {
  const at = ([clientX, clientY]: [number, number]) => ({ clientX, clientY, pointerId: 1, button: 0 });
  const node = layer(view);
  await act(async () => {
    fireEvent.pointerDown(node, at(from));
    fireEvent.pointerMove(node, at(to));
    fireEvent.pointerUp(node, at(to));
  });
  await view.settle();
};
const px = (...values: number[]) => values.map((value) => value * EMU_PER_PX);
const added = (view: View) => boxes(view.h).at(-1)!;

describe('adding by drawing', () => {
  it('draws a text box with the pointer and opens it for typing', async () => {
    const view = await mount();
    await press(view, 'Text box');
    await drag(view, [100, 50], [300, 90]);
    expect(added(view).frame).toStrictEqual(px(100, 50, 200, 40));
    expect(layer(view) === null).toBe(true);
    expect(view.find(`button[data-id="${added(view).id}"]`).getAttribute('aria-pressed')).toBe('true');
    expect(view.find('[data-text-layer]') === null).toBe(false);
  });

  it('sets a shape of the usual size where a click was', async () => {
    const view = await mount();
    await press(view, 'Shape');
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(SHAPE_NAMES.size);
    await item('Ellipse');
    await drag(view, [100, 50], [101, 51]);
    expect([added(view).geom, added(view).frame]).toStrictEqual(['ellipse', [...px(100, 50), 1_828_800, 1_828_800]]);
    expect(view.find('[data-announce]').textContent).toBe('Shape added');
    expect(view.find('[data-text-layer]') === null).toBe(true);
  });

  it('keeps the direction a line was drawn in', async () => {
    const view = await mount();
    await press(view, 'Line');
    await item('Straight');
    await drag(view, [300, 90], [100, 50]);
    expect(added(view)).toMatchObject({ frame: px(100, 50, 200, 40), flipH: true, flipV: true });
  });

  it('is left when another slide opens', async () => {
    const view = await mount(room(slidesOf(2)));
    await press(view, 'Text box');
    expect(layer(view) === null).toBe(false);
    await act(async () => void fireEvent.click(view.options()[1]));
    expect([view.open(), layer(view) === null]).toStrictEqual([2, true]);
    await act(async () => void fireEvent.click(view.options()[0]));
    expect(layer(view) === null).toBe(true);
  });

  it('is left with Escape, with nothing written', async () => {
    const view = await mount();
    const writes = () => view.h.room.joined().flatMap((conn) => conn.updates()).length;
    const before = writes();
    await press(view, 'Text box');
    act(() => void view.key('Escape', {}, document.body));
    await view.settle();
    expect(layer(view) === null).toBe(true);
    expect(writes()).toBe(before);
  });

  it('puts it in the middle of the slide when chosen by a key', async () => {
    const view = await mount();
    await press(view, 'Shape');
    await item('Rect', 0);
    await view.settle();
    const [width, height] = served(view.h, (model) => model.size);
    expect(added(view).frame).toStrictEqual([(width - 1_828_800) / 2, (height - 1_828_800) / 2, 1_828_800, 1_828_800]);
    expect(layer(view) === null).toBe(true);
  });

  it('adds a slide with the chosen layout, each drawn small', async () => {
    const view = await mount();
    await press(view, 'New slide with a layout');
    const layouts = served(view.h, (model) => model.layouts());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((each) => each.textContent)).toStrictEqual(layouts.map((layout) => layout.name));
    expect(items.every((each) => each.querySelector('[inert]') !== null)).toBe(true);
    await act(async () => void fireEvent.click(items[2]));
    await view.settle();
    const made = slideIds(view.h)[1];
    expect(served(view.h, (model) => model.slides()[1])).toMatchObject({ id: made, layout: layouts[2].id });
    expect(view.open()).toBe(2);
  });
});
