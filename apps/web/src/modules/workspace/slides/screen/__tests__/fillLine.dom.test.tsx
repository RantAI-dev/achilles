// Fill and outline of the chosen boxes, from the toolbar.
import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import type { SlideElement } from '../../deck';
import { boxes, mount, room } from './support';

type View = Awaited<ReturnType<typeof mount>>;

const PX = 9_525;
/** Two shapes, a line and a table. */
async function opened() {
  const ids = { a: '', b: '', line: '', table: '' };
  const h = room((model) => {
    const at = (x: number, y: number) => [x * PX, y * PX, 100 * PX, 100 * PX] as const;
    ids.a = model.actions.addShape('s1', 'rect', at(100, 100)) as string;
    ids.b = model.actions.addShape('s1', 'ellipse', at(300, 100)) as string;
    ids.line = model.actions.addLine('s1', 'straight', at(500, 100), null) as string;
    ids.table = model.actions.addTable('s1', 2, 2, at(700, 100)) as string;
  });
  return { view: await mount(h), ids };
}

const box = (view: View, id: string) => boxes(view.h).find((each) => each.id === id) as SlideElement & { fill?: { type: string; color?: { hex: string } } };
const fill = (view: View, id: string) => box(view, id).fill!.color?.hex ?? box(view, id).fill!.type;
const stroke = (view: View, id: string) => {
  const found = box(view, id);
  return found.kind !== 'table' && found.stroke.type === 'solid' ? [found.stroke.color.hex, found.stroke.width, found.stroke.dash] : ['none'];
};

async function choose(view: View, ...ids: string[]) {
  // A click on a box that is already chosen keeps the others with it.
  await act(async () => void fireEvent.keyDown(view.app(), { key: 'Escape' }));
  for (const [at, id] of ids.entries()) await act(async () => void fireEvent.click(view.box(id), { shiftKey: at > 0 }));
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const none = (name: string | RegExp) => screen.queryByRole('button', { name }) === null;
async function press(view: View, name: string | RegExp) {
  await act(async () => void fireEvent.click(button(name)));
  await view.settle();
}
async function pick(view: View, menu: RegExp, option: string) {
  await press(view, menu);
  await act(async () => void fireEvent.click(screen.getByRole('menuitemradio', { name: option })));
  await view.settle();
}
const close = async (view: View) => {
  await act(async () => void fireEvent.keyDown(document.querySelector('[role="dialog"]')!, { key: 'Escape' }));
  await view.settle();
};

describe('fill and line', () => {
  it('are offered for what has them', async () => {
    const { view, ids } = await opened();
    expect([none(/^Fill colour/), none(/^Line colour/)]).toStrictEqual([true, true]);
    await choose(view, ids.a);
    expect([none(/^Fill colour/), none(/^Line colour/), none(/^Line width/), none(/^Line dash/), none(/^Line start/)]).toStrictEqual([false, false, false, false, true]);
    await choose(view, ids.line);
    expect([none(/^Fill colour/), none(/^Line colour/), none(/^Line start/), none(/^Line end/)]).toStrictEqual([true, false, false, false]);
    await press(view, 'Line colour');
    expect(none('No line')).toBe(true);
    await close(view);
    await choose(view, ids.table);
    expect([none(/^Fill colour/), none(/^Line colour/), none('Arrange')]).toStrictEqual([true, true, false]);
  });

  it('fill several boxes with a theme colour or none, each as one step', async () => {
    const { view, ids } = await opened();
    await choose(view, ids.a, ids.b);
    const before = fill(view, ids.a);
    await press(view, 'Fill colour');
    await press(view, 'Accent 2');
    expect([fill(view, ids.a), fill(view, ids.b)]).toStrictEqual(['#c2410c', '#c2410c']);
    await press(view, 'Fill colour');
    expect(button('Accent 2').getAttribute('aria-pressed')).toBe('true');
    await press(view, 'No fill');
    expect([fill(view, ids.a), fill(view, ids.b)]).toStrictEqual(['none', 'none']);
    await press(view, 'Undo');
    await press(view, 'Undo');
    expect([fill(view, ids.a), fill(view, ids.b)]).toStrictEqual([before, before]);
  });

  it('show what differs as mixed, and change one part of the outlines without the rest', async () => {
    const { view, ids } = await opened();
    await choose(view, ids.a);
    await press(view, 'Fill colour');
    await press(view, 'Accent 3');
    await press(view, 'Line colour');
    await press(view, 'Accent 4');
    await choose(view, ids.a, ids.b);
    expect([none('Fill colour: mixed'), none('Line colour: mixed'), none('Line width: 1 pt'), none('Line dash: Solid')]).toStrictEqual([false, false, false, false]);
    const colours = [stroke(view, ids.a)[0], stroke(view, ids.b)[0]];
    await pick(view, /^Line width/, '3 pt');
    expect([stroke(view, ids.a), stroke(view, ids.b)]).toStrictEqual([
      [colours[0], 38_100, 'solid'],
      [colours[1], 38_100, 'solid'],
    ]);
    await choose(view, ids.a);
    await pick(view, /^Line dash/, 'Dot');
    await choose(view, ids.a, ids.b);
    expect(none('Line dash: Mixed')).toBe(false);
    await press(view, 'Line colour: mixed');
    await press(view, 'No line');
    expect([stroke(view, ids.a), stroke(view, ids.b)]).toStrictEqual([['none'], ['none']]);
    expect(none('Line width: None')).toBe(false);
  });

  it('show two different gradients as mixed', async () => {
    const ids: string[] = [];
    const h = room((model) => {
      for (const [x, color] of [[100, 'accent1'], [300, 'accent2']] as const) {
        const id = model.actions.addShape('s1', 'rect', [x * PX, 100 * PX, 100 * PX, 100 * PX]) as string;
        model.actions.format('s1', [id], { fill: { type: 'gradient', angle: 0, stops: [[0, { c: color }], [100_000, { c: 'lt1' }]] } });
        ids.push(id);
      }
    });
    const view = await mount(h);
    await choose(view, ids[0]!);
    expect(none('Fill colour')).toBe(false);
    await choose(view, ids[0]!, ids[1]!);
    expect(none('Fill colour: mixed')).toBe(false);
  });

  it('close after a choice, and give the focus back to the button', async () => {
    const { view, ids } = await opened();
    await choose(view, ids.a);
    for (const name of ['Accent 2', 'No fill']) {
      await press(view, /^Fill colour/);
      await press(view, name);
      expect(document.querySelector('[role="dialog"]') === null).toBe(true);
      expect(document.activeElement === button(/^Fill colour/)).toBe(true);
    }
  });

  it('give a line its ends and dash', async () => {
    const { view, ids } = await opened();
    await choose(view, ids.line);
    await pick(view, /^Line end/, 'Arrow');
    await pick(view, /^Line start/, 'Oval');
    await pick(view, /^Line dash/, 'Long dash');
    const line = box(view, ids.line);
    expect(line.kind === 'line' && line.ends).toStrictEqual(['oval', 'arrow']);
    expect(stroke(view, ids.line)[2]).toBe('longDash');
  });

  it('write nothing from a menu that was open when the right went', async () => {
    const { view, ids } = await opened();
    await choose(view, ids.a);
    await press(view, 'Fill colour');
    const swatch = button('Accent 2');
    const before = fill(view, ids.a);
    await act(async () => view.h.room.setRole('ada', 'viewer'));
    await view.settle();
    await act(async () => void fireEvent.click(screen.queryByRole('button', { name: 'Accent 2' }) ?? swatch));
    await view.settle();
    expect([fill(view, ids.a), view.session.getSnapshot().unsent]).toStrictEqual([before, 0]);
  });
});
