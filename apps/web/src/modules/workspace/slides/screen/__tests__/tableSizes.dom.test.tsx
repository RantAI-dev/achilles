import { describe, expect, it } from 'bun:test';
import { act, fireEvent } from '@testing-library/react';
import { EMU_PER_PX } from '../../stage/units';
import type { Presence } from '../presence';
import { mount, other } from './support';
import { choose, deck, field, HIGH, key, LEFT, point, table, tableChosen, TOP, WIDE, type View } from './tableSupport';

const line = (view: View, name: string) => view.find(`[data-line="${name}"]`);
const at = (clientX: number, clientY: number) => ({ clientX, clientY, pointerId: 1, button: 0, buttons: 1, pointerType: 'mouse' });
const hold = async (view: View, name: string, from: [number, number], to: [number, number]) => {
  const strip = line(view, name);
  await act(async () => {
    fireEvent.pointerDown(strip, at(...from));
    fireEvent.pointerMove(strip, at(...to));
  });
  await view.settle();
  return { release: async () => (await act(async () => void fireEvent.pointerUp(strip, at(...to))), view.settle()) };
};
const px = (sizes: readonly { size: number }[]) => sizes.map((track) => Math.round(track.size / EMU_PER_PX));

describe('the lines of a table', () => {
  it('are dragged to size a column or a row, written once when let go', async () => {
    const view = await mount(deck());
    await point(view, 0, 0);
    const column = await hold(view, 'column 1', [LEFT + WIDE, TOP + 20], [LEFT + WIDE + 64, TOP + 90]);
    expect(px(table(view).cols)).toStrictEqual([WIDE, WIDE, WIDE, WIDE]);
    expect(line(view, 'moved').style.left).toBe(`${WIDE + 64}px`);
    await column.release();
    expect([px(table(view).cols), px([{ size: table(view).frame[2] }])]).toStrictEqual([[192, WIDE, WIDE, WIDE], [576]]);
    expect([tableChosen(view), line(view, 'moved') === null]).toStrictEqual([true, true]);
    await (await hold(view, 'row 2', [LEFT + 10, TOP + 2 * HIGH], [LEFT + 300, TOP + 2 * HIGH + 20])).release();
    expect(px(table(view).rows)).toStrictEqual([HIGH, 60, HIGH]);
    // Never to nothing.
    await (await hold(view, 'column 2', [LEFT + 192 + WIDE, TOP], [0, TOP])).release();
    expect(px(table(view).cols)[1]).toBe(10);
  });

  it('are not where a merged cell goes across them', async () => {
    const view = await mount(deck((model) => {
      const made = model.page('s1')!.elements.find((element) => element.kind === 'table')!;
      if (made.kind !== 'table') return;
      model.actions.merge('s1', made.id, { from: [made.rows[0].id, made.cols[0].id], to: [made.rows[0].id, made.cols[1].id] });
    }));
    await point(view, 0, 0);
    const strips = [...document.querySelectorAll<HTMLElement>('[data-line="column 1"]')];
    expect(strips.map((strip) => [strip.style.top, strip.style.height])).toStrictEqual([[`${HIGH}px`, `${2 * HIGH}px`]]);
  });

  it('leave an open text open', async () => {
    const view = await mount(deck());
    await choose(view, 0, 0);
    await key(view, 'Enter');
    await (await hold(view, 'column 1', [LEFT + WIDE, TOP + 20], [LEFT + WIDE + 32, TOP + 20])).release();
    expect([field(view) === null, px(table(view).cols)[0]]).toStrictEqual([false, WIDE + 32]);
  });

  it('show the others the drag, and Escape ends it with nothing written', async () => {
    const view = await mount(deck());
    const sent: (Presence | null)[] = [];
    const real = view.session.setAwareness.bind(view.session);
    view.session.setAwareness = (state) => (sent.push(state as Presence | null), real(state));
    await point(view, 0, 0);
    const held = await hold(view, 'column 1', [LEFT + WIDE, TOP], [LEFT + WIDE + 40, TOP]);
    const drag = sent.at(-1)!.drag as { to: Record<string, number[]> };
    expect(Math.round(drag.to[table(view).id][2] / EMU_PER_PX)).toBe(4 * WIDE + 40);
    await key(view, 'Escape');
    expect([sent.at(-1)!.drag, line(view, 'moved') === null]).toStrictEqual([undefined, true]);
    await held.release();
    expect([px(table(view).cols)[0], tableChosen(view)]).toStrictEqual([WIDE, true]);
  });

  it('stop being dragged when somebody deletes their table', async () => {
    const view = await mount(deck());
    const bea = await other(view.h);
    await point(view, 0, 0);
    const held = await hold(view, 'column 1', [LEFT + WIDE, TOP], [LEFT + WIDE + 40, TOP]);
    const id = table(view).id;
    await bea.does((model) => void model.actions.remove('s1', [id]));
    await view.settle();
    expect(line(view, 'column 1') === null && line(view, 'moved') === null).toBe(true);
    await held.release();
    expect(table(view)).toBeUndefined();
  });
});
