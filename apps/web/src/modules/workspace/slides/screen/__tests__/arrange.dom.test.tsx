// Arranging the chosen boxes: order, align, spacing and groups, from the toolbar and by key.
import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import { boxes, mount, room } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const PX = 9_525;
/** Three shapes of 100 by 100, stepping down and to the right. */
async function opened(userId = 'ada') {
  const ids: string[] = [];
  const h = room((model) => {
    for (const [x, y] of [[100, 100], [300, 200], [500, 300]]) ids.push(model.actions.addShape('s1', 'rect', [x! * PX, y! * PX, 100 * PX, 100 * PX]) as string);
  });
  const view = await mount(h, userId);
  return { view, ids };
}

const shapes = (view: View, ids: readonly string[]) => boxes(view.h).filter((box) => ids.includes(box.id));
const order = (view: View, ids: readonly string[]) => shapes(view, ids).map((box) => ids.indexOf(box.id));
const lefts = (view: View, ids: readonly string[]) => ids.map((id) => shapes(view, ids).find((box) => box.id === id)!.frame[0] / PX);
const groups = (view: View, ids: readonly string[]) => ids.map((id) => shapes(view, ids).find((box) => box.id === id)!.group);

/** By key, as a screen reader would: a click without a pointer. */
async function choose(view: View, ...ids: string[]) {
  for (const [at, id] of ids.entries()) await act(async () => void fireEvent.click(view.box(id), { shiftKey: at > 0 }));
}

const press = async (view: View, name: string) => {
  await act(async () => void fireEvent.click(view.getByRole('button', { name })));
  await view.settle();
};

const item = (name: string) => screen.getByRole('menuitem', { name });

async function arrange(view: View, name: string) {
  await press(view, 'Arrange');
  await act(async () => void fireEvent.click(item(name)));
  await view.settle();
}

describe('the arrange menu', () => {
  it('is there for chosen boxes only, and not for a reader', async () => {
    const { view, ids } = await opened();
    expect(view.queryByRole('button', { name: 'Arrange' }) === null).toBe(true);
    await choose(view, ids[0]!);
    expect(view.queryByRole('button', { name: 'Arrange' }) === null).toBe(false);
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(view.queryByRole('button', { name: 'Arrange' }) === null).toBe(true);
  });

  it('puts a box to the front and back, and one step forward and backward, each one step to undo', async () => {
    const { view, ids } = await opened();
    await choose(view, ids[0]!);
    await arrange(view, 'Bring to front');
    expect(order(view, ids)).toStrictEqual([1, 2, 0]);
    expect(view.find('[data-announce]').textContent).toBe('Brought to front');
    await press(view, 'Undo');
    expect(order(view, ids)).toStrictEqual([0, 1, 2]);
    await arrange(view, 'Bring forward');
    expect(order(view, ids)).toStrictEqual([1, 0, 2]);
    await arrange(view, 'Send backward');
    expect(order(view, ids)).toStrictEqual([0, 1, 2]);
    await choose(view, ids[2]!);
    await arrange(view, 'Send to back');
    // Behind the placeholders too.
    expect(boxes(view.h)[0]!.id).toBe(ids[2]!);
  });

  it('does the same by the keys of Google Slides, and groups by them', async () => {
    const { view, ids } = await opened();
    await choose(view, ids[0]!);
    const key = async (name: string, init: KeyboardEventInit) => {
      await act(async () => void view.key(name, init, view.box(ids[0]!)));
      await view.settle();
    };
    await key('ArrowUp', { ctrlKey: true });
    expect(order(view, ids)).toStrictEqual([1, 0, 2]);
    await key('ArrowUp', { ctrlKey: true, shiftKey: true });
    expect(order(view, ids)).toStrictEqual([1, 2, 0]);
    await key('ArrowDown', { ctrlKey: true });
    expect(order(view, ids)).toStrictEqual([1, 0, 2]);
    await key('ArrowDown', { ctrlKey: true, shiftKey: true });
    expect(boxes(view.h)[0]!.id).toBe(ids[0]!);
    await choose(view, ids[0]!, ids[1]!);
    await key('g', { code: 'KeyG', ctrlKey: true, altKey: true });
    expect(groups(view, ids)[0]).not.toBe(null);
    expect(groups(view, ids)[1]).toBe(groups(view, ids)[0]!);
    await key('g', { code: 'KeyG', ctrlKey: true, altKey: true, shiftKey: true });
    expect(groups(view, ids)).toStrictEqual([null, null, null]);
  });

  it('aligns one box to the slide and several to each other, spaces and centres them', async () => {
    const { view, ids } = await opened();
    await choose(view, ids[1]!);
    await arrange(view, 'Align left');
    expect(lefts(view, ids)).toStrictEqual([100, 0, 500]);
    await press(view, 'Undo');
    await choose(view, ids[0]!, ids[1]!, ids[2]!);
    await arrange(view, 'Align left');
    expect(lefts(view, ids)).toStrictEqual([100, 100, 100]);
    await press(view, 'Undo');
    expect(lefts(view, ids)).toStrictEqual([100, 300, 500]);
    await arrange(view, 'Centre on slide horizontally');
    expect(lefts(view, ids)).toStrictEqual([390, 590, 790]);
    await arrange(view, 'Align bottom');
    expect(shapes(view, ids).map((box) => box.frame[1] / PX)).toStrictEqual([300, 300, 300]);
    await act(async () => void fireEvent.click(view.getByRole('button', { name: 'Undo' })));
    await view.settle();
    // As they step now they are even already: the last one goes down to the edge first. A click on a
    // chosen box keeps the others with it, so the choice is cleared before each new one.
    const clear = () => act(async () => void fireEvent.keyDown(view.app(), { key: 'Escape' }));
    await clear();
    await choose(view, ids[2]!);
    await arrange(view, 'Align bottom');
    await clear();
    await choose(view, ids[0]!, ids[1]!, ids[2]!);
    await arrange(view, 'Space evenly down');
    expect(view.find('[data-announce]').textContent).toBe('Spaced evenly');
    expect(shapes(view, ids).map((box) => box.frame[1] / PX)).toStrictEqual([100, 360, 620]);
  });

  it('turns off what the chosen boxes cannot do, and groups and ungroups them', async () => {
    const { view, ids } = await opened();
    const off = async () => {
      await press(view, 'Arrange');
      const names = screen.getAllByRole('menuitem').filter((one) => one.getAttribute('aria-disabled') === 'true').map((one) => one.textContent);
      await act(async () => void fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' }));
      await view.settle();
      return names;
    };
    await choose(view, ids[0]!, ids[1]!);
    expect(await off()).toStrictEqual(['Space evenly across', 'Space evenly down', 'Ungroup']);
    await arrange(view, 'Group');
    expect(groups(view, ids)[0]).not.toBe(null);
    expect(await off()).toStrictEqual(['Space evenly across', 'Space evenly down', 'Group']);
    await arrange(view, 'Ungroup');
    expect(groups(view, ids)).toStrictEqual([null, null, null]);
  });

  it('writes nothing from a menu that was open when the right went', async () => {
    const { view, ids } = await opened();
    await choose(view, ids[0]!);
    await press(view, 'Arrange');
    const held = item('Bring to front');
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await act(async () => void fireEvent.click(screen.queryByRole('menuitem', { name: 'Bring to front' }) ?? held));
    await view.settle();
    expect([order(view, ids), view.session.getSnapshot().unsent]).toStrictEqual([[0, 1, 2], 0]);
  });
});
