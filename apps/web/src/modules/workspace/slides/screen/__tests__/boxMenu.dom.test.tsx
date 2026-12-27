// The context menu of a box: the entries of the arrange menu, by a right press or by key.
import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import { boxes, mount, room } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const PX = 9_525;
/** Three shapes of 100 by 100, stepping down and to the right, clear of each other. */
async function opened(userId = 'ada') {
  const ids: string[] = [];
  const h = room((model) => {
    for (const [x, y] of [[100, 100], [300, 250], [500, 400]]) ids.push(model.actions.addShape('s1', 'rect', [x! * PX, y! * PX, 100 * PX, 100 * PX]) as string);
  });
  const view = await mount(h, userId);
  return { view, ids };
}

const shapes = (view: View, ids: readonly string[]) => boxes(view.h).filter((box) => ids.includes(box.id));
const order = (view: View, ids: readonly string[]) => shapes(view, ids).map((box) => ids.indexOf(box.id));
const lefts = (view: View, ids: readonly string[]) => ids.map((id) => shapes(view, ids).find((box) => box.id === id)!.frame[0] / PX);
const chosen = (view: View, ids: readonly string[]) => ids.map((id) => view.box(id).getAttribute('aria-pressed') === 'true');
const menu = () => screen.queryByRole('menu');

/** A right press at a point of the slide, which the test window draws at 100 %. */
async function rightPress(view: View, target: Element, [clientX, clientY]: readonly [number, number]) {
  let taken = false;
  await act(async () => void (taken = !fireEvent.contextMenu(target, { button: 2, clientX, clientY })));
  await view.settle();
  return taken;
}

/** What Shift+F10 and the menu key send: a context menu without a button, on what has the focus. */
async function byKey(view: View, target: HTMLElement) {
  await act(async () => {
    target.focus();
    fireEvent.contextMenu(target, { button: 0 });
  });
  await view.settle();
}

async function pick(view: View, name: string) {
  await act(async () => void fireEvent.click(screen.getByRole('menuitem', { name })));
  await view.settle();
}

describe('the context menu of a box', () => {
  it('takes the box under a right press and holds the arrange entries', async () => {
    const { view, ids } = await opened();
    expect(await rightPress(view, view.box(ids[2]!), [550, 450])).toBe(true);
    expect(chosen(view, ids)).toStrictEqual([false, false, true]);
    expect(screen.getByRole('menuitem', { name: 'Group' }).getAttribute('aria-disabled')).toBe('true');
    await pick(view, 'Send to back');
    expect(order(view, ids)).toStrictEqual([2, 0, 1]);
    expect(menu() === null).toBe(true);
  });

  it('keeps the chosen boxes for a right press on one of them, and acts on all as one step', async () => {
    const { view, ids } = await opened();
    await act(async () => void fireEvent.click(view.box(ids[0]!)));
    await act(async () => void fireEvent.click(view.box(ids[1]!), { shiftKey: true }));
    await rightPress(view, view.box(ids[1]!), [350, 300]);
    expect(chosen(view, ids)).toStrictEqual([true, true, false]);
    await pick(view, 'Align left');
    expect(lefts(view, ids)).toStrictEqual([100, 100, 500]);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    await view.settle();
    expect(lefts(view, ids)).toStrictEqual([100, 300, 500]);
  });

  it('opens by key for the box that has the focus, which gets it back', async () => {
    const { view, ids } = await opened();
    await byKey(view, view.box(ids[1]!));
    expect(menu() === null).toBe(false);
    expect(chosen(view, ids)).toStrictEqual([false, true, false]);
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: 'Escape' }));
    await view.settle();
    expect(menu() === null).toBe(true);
    expect(document.activeElement === view.box(ids[1]!)).toBe(true);
  });

  it('leaves a right press beside the boxes to the browser', async () => {
    const { view } = await opened();
    expect(await rightPress(view, view.app(), [900, 100])).toBe(false);
    expect(menu() === null).toBe(true);
  });

  it('writes nothing once the right has gone, and is not there for a reader', async () => {
    const { view, ids } = await opened();
    await rightPress(view, view.box(ids[2]!), [550, 450]);
    const entry = screen.getByRole('menuitem', { name: 'Send to back' });
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await act(async () => void fireEvent.click(screen.queryByRole('menuitem', { name: 'Send to back' }) ?? entry));
    await view.settle();
    expect([order(view, ids), view.session.getSnapshot().unsent, menu() === null]).toStrictEqual([[0, 1, 2], 0, true]);
  });
});
