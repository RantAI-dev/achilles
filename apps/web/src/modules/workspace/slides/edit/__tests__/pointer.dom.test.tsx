import { describe, expect, it } from 'bun:test';
import { fireEvent, waitFor } from '@testing-library/react';
import { emu, image, line, page, shape } from '../../stage/__tests__/slideFixtures';
import { a, b, mount } from './overlayHarness';

const frame = (x: number, y: number, w: number, h: number) => [emu(x), emu(y), emu(w), emu(h)];
const frameOf = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

describe('the boxes of a page', () => {
  it('are buttons in drawing order, named with their place, only those of the page itself', () => {
    const own = image('p', { alt: 'Team photo' });
    const { container } = mount([shape('m', { from: 'master' }), shape('t', { from: 'layout' }), a, own]);
    expect([...container.querySelectorAll('button')].map((node) => node.getAttribute('aria-label'))).toEqual([
      'Shape, at 10, 20, 200 by 100',
      'Team photo, at 10, 20, 200 by 100',
    ]);
  });
});

describe('clicks', () => {
  it('select a box, add one with Shift, and clear on an empty place', () => {
    const ui = mount();
    ui.click(50, 50);
    expect(ui.selected()).toEqual(['a']);
    ui.click(450, 350, { shiftKey: true });
    expect(ui.selected()).toEqual(['a', 'b']);
    ui.click(450, 350, { shiftKey: true });
    expect(ui.selected()).toEqual(['a']);
    ui.click(700, 50);
    expect(ui.selected()).toEqual([]);
    expect(ui.calls.place).toEqual([]);
  });

  it('select the box under them, not one of the master with the same id', () => {
    const ui = mount([shape('a', { from: 'master', frame: [emu(600), 0, emu(100), emu(100)] }), a]);
    ui.click(650, 50);
    expect(ui.selected()).toEqual([]);
    ui.click(50, 50);
    expect(ui.selected()).toEqual(['a']);
  });

  it('go into a group on the second one, and edit on a double click', () => {
    const ui = mount([shape('a', { group: 'g' }), shape('b', { group: 'g', frame: b.frame })]);
    ui.click(50, 50);
    expect(ui.selected()).toEqual(['a', 'b']);
    ui.click(50, 50);
    expect(ui.selected()).toEqual(['a']);
    fireEvent.doubleClick(ui.root, { clientX: 50, clientY: 50 });
    expect(ui.calls.edit).toEqual([['a', [emu(50), emu(50)]]]);
  });

  it('take a box drawn from an empty place', () => {
    const ui = mount();
    ui.down(700, 500);
    ui.to(450, 350);
    expect(ui.find('[data-band]') === null).toBe(false);
    ui.up(450, 350);
    expect(ui.selected()).toEqual(['b']);
    expect(ui.find('[data-band]') === null).toBe(true);
    ui.drag([0, 0], [700, 500], { shiftKey: true });
    expect(ui.selected()).toEqual(['a', 'b']);
    expect(ui.calls.select.at(-1)).toEqual(['b', 'a']);
  });
});

describe('a drag of boxes', () => {
  it('reports once a frame and places once at the end', async () => {
    const ui = mount();
    ui.down(50, 50);
    ui.to(60, 50);
    ui.to(80, 70);
    expect(ui.calls.drag).toEqual([]);
    await frameOf();
    expect(ui.calls.drag).toEqual([{ a: { frame: frame(40, 40, 200, 100), rot: 0, flip: null } }]);
    ui.up(80, 70);
    expect(ui.calls.place).toEqual([[{ a: { frame: frame(40, 40, 200, 100), rot: 0, flip: null } }, false]]);
    expect(ui.calls.drag.at(-1)).toBeNull();
  });

  it('takes the point and the keys of the release, and sends no frame after it', async () => {
    const ui = mount();
    ui.down(50, 50);
    ui.to(60, 50);
    ui.up(200, 200);
    expect(ui.calls.place).toEqual([[{ a: { frame: frame(160, 170, 200, 100), rot: 0, flip: null } }, false]]);
    await frameOf();
    expect(ui.calls.drag).toEqual([]);
    ui.change({ page: page([a, b]) });
    ui.down(50, 50);
    ui.to(150, 60, { shiftKey: true });
    ui.up(150, 60);
    expect(ui.calls.place[1][0].a.frame).toEqual(frame(110, 30, 200, 100));
    ui.down(50, 50);
    ui.to(90, 50);
    await frameOf();
    ui.up(70, 50);
    expect(ui.calls.drag.map((places) => places && places.a.frame)).toEqual([frame(50, 20, 200, 100), null]);
  });

  it('draws the box of an empty place to where it is released, adding only with Shift still down', () => {
    const ui = mount([a, b], { selection: ['a'] });
    ui.down(700, 500, { shiftKey: true });
    ui.to(600, 450, { shiftKey: true });
    ui.up(450, 350);
    expect(ui.selected()).toEqual(['b']);
  });

  it('leaves a press that barely moves what it was', () => {
    const ui = mount([a, b], { selection: ['a', 'b'] });
    ui.down(50, 50);
    ui.up(52, 51, { shiftKey: true });
    expect([ui.selected(), ui.calls.place]).toEqual([['a'], []]);
  });

  it('counts the zoom', () => {
    const ui = mount([a], { scale: 0.5 });
    ui.drag([20, 20], [70, 20]);
    expect(ui.calls.place[0][0].a.frame).toEqual(frame(110, 20, 200, 100));
  });

  it('begins only after a small distance, and places nothing that did not change', () => {
    const ui = mount();
    ui.drag([50, 50], [52, 51]);
    ui.down(50, 50);
    ui.to(90, 90);
    ui.to(50, 50);
    ui.up(50, 50);
    expect(ui.calls.place).toEqual([]);
  });

  it('copies with Ctrl, keeps the axis with Shift', () => {
    const ui = mount();
    ui.drag([50, 50], [250, 60], { ctrlKey: true });
    expect(ui.calls.place[0][1]).toBe(true);
    ui.click(700, 50);
    ui.down(450, 350);
    ui.to(600, 360, { shiftKey: true });
    ui.up(600, 360, { shiftKey: true });
    expect(ui.calls.place[1]).toEqual([{ b: { frame: frame(550, 300, 100, 100), rot: 0, flip: null } }, false]);
  });

  it('takes up a key pressed while the pointer rests', () => {
    const ui = mount();
    ui.down(50, 50);
    ui.to(150, 60);
    fireEvent.keyDown(window, { key: 'Shift', shiftKey: true });
    ui.up(150, 60, { shiftKey: true });
    expect(ui.calls.place[0][0].a.frame).toEqual(frame(110, 20, 200, 100));
  });

  it('holds to the guides of the others and shows them, unless Alt is down', () => {
    const ui = mount();
    ui.down(50, 50);
    // The left side of `a` comes within reach of the left side of `b`.
    ui.to(437, 50);
    expect(ui.find('[data-guide]') === null).toBe(false);
    ui.up(437, 50);
    expect(ui.calls.place[0][0].a.frame[0]).toBe(emu(400));
    ui.change({ page: page([a, b]) });
    ui.drag([50, 50], [437, 50], { altKey: true });
    expect(ui.calls.place[1][0].a.frame[0]).toBe(emu(397));
  });

  it('is put back by Escape and by a cancelled pointer', async () => {
    const ui = mount();
    for (const stop of [() => fireEvent.keyDown(window, { key: 'Escape' }), () => fireEvent.pointerCancel(ui.root, { pointerId: 1 })]) {
      ui.down(50, 50);
      ui.to(150, 150);
      await frameOf();
      stop();
      ui.up(150, 150);
      expect(ui.calls.drag.at(-1)).toBeNull();
    }
    expect(ui.calls.place).toEqual([]);
    expect(ui.selected()).toEqual(['a']);
  });

  it('ends when the overlay loses the pointer, not when a box under it does', () => {
    const ui = mount();
    ui.down(50, 50);
    ui.to(150, 50);
    // A finger holds the box it touched until the overlay takes it over.
    fireEvent.lostPointerCapture(ui.box('a'), { pointerId: 1 });
    ui.up(150, 50);
    expect(ui.calls.place).toHaveLength(1);
    ui.down(450, 350);
    ui.to(600, 350);
    fireEvent.lostPointerCapture(ui.root, { pointerId: 1 });
    ui.up(600, 350);
    expect(ui.calls.place).toHaveLength(1);
  });

  it('follows one pointer and only the main button', () => {
    const ui = mount();
    ui.down(50, 50, { button: 2 });
    expect(ui.selected()).toEqual([]);
    ui.down(50, 50);
    ui.down(450, 350, { pointerId: 2 });
    ui.to(300, 300, { pointerId: 2 });
    ui.up(300, 300, { pointerId: 2 });
    ui.to(60, 50);
    ui.up(60, 50);
    expect(ui.calls.place).toEqual([[{ a: { frame: frame(20, 20, 200, 100), rot: 0, flip: null } }, false]]);
  });

  it('ends without placing when a box goes or editing is no longer allowed', async () => {
    const ui = mount();
    for (const change of [{ page: page([b]) }, { editable: false }]) {
      ui.change({ page: page([a, b]), editable: true });
      ui.down(50, 50);
      ui.to(150, 150);
      await frameOf();
      ui.change(change);
      ui.up(150, 150);
      expect(ui.calls.drag.at(-1)).toBeNull();
    }
    expect(ui.calls.place).toEqual([]);
  });

  it('goes on from where it began when another moves the box meanwhile, and wins', () => {
    const ui = mount();
    ui.down(50, 50);
    ui.to(60, 50);
    ui.change({ page: page([shape('a', { frame: [emu(600), emu(20), emu(200), emu(100)] }), b]) });
    ui.to(80, 50);
    ui.up(80, 50);
    expect(ui.calls.place[0][0].a.frame).toEqual(frame(40, 20, 200, 100));
  });
});

describe('handles', () => {
  it('size the box they belong to', () => {
    const ui = mount([a], { selection: ['a'] });
    ui.drag([210, 120], [260, 140], {}, ui.handle('se')!);
    expect(ui.calls.place).toEqual([[{ a: { frame: frame(10, 20, 250, 120), rot: 0, flip: null } }, false]]);
  });

  it('turn it, and several together', async () => {
    const ui = mount([a], { selection: ['a'] });
    ui.drag([110, -4], [234, 70], {}, ui.handle('turn')!);
    expect(ui.calls.place[0][0].a.rot).toBe(90 * 60_000);
    ui.unmount();
    const two = mount([a, b], { selection: ['a', 'b'] });
    expect(two.handle('turn') === null).toBe(false);
    two.drag([500, 400], [745, 590], {}, two.handle('se')!);
    expect(two.calls.place[0][0]).toEqual({
      a: { frame: frame(10, 20, 300, 150), rot: 0, flip: null },
      b: { frame: frame(595, 440, 150, 150), rot: 0, flip: null },
    });
  });

  it('are two ends on a line, and no turn for a table', () => {
    const ui = mount([line('l', { frame: [emu(100), emu(100), emu(200), 0] })], { selection: ['l'] });
    expect([ui.handle('se'), ui.handle('turn')]).toEqual([null, null]);
    ui.drag([300, 100], [300, 200], {}, ui.handle('end')!);
    expect(ui.calls.place[0][0].l.frame).toEqual(frame(100, 100, 200, 100));
    ui.unmount();
    const table = mount([{ id: 't', from: 'slide', frame: [0, 0, emu(300), emu(90)], rot: 0, flipH: false, flipV: false, group: null, placeholder: null, name: null, alt: null, kind: 'table', fill: { type: 'none' }, headerRow: false, rows: [], cols: [], cells: [] }], { selection: ['t'] });
    expect(table.handle('se') === null).toBe(false);
    expect(table.handle('turn') === null).toBe(true);
  });

  it('are not there to a reader, who can still select', () => {
    const ui = mount([a, b], { editable: false });
    ui.drag([50, 50], [150, 150]);
    expect(ui.selected()).toEqual(['a']);
    expect(ui.handle('se') === null).toBe(true);
    expect(ui.calls.place).toEqual([]);
  });
});

describe('a finger', () => {
  const touch = { pointerType: 'touch' };

  it('selects with a tap and moves only what was selected', async () => {
    const ui = mount();
    ui.drag([50, 50], [50, 200], touch);
    expect(ui.selected()).toEqual([]);
    ui.click(50, 50, touch);
    expect(ui.selected()).toEqual(['a']);
    ui.drag([450, 350], [450, 200], touch);
    expect(ui.calls.place).toEqual([]);
    ui.drag([50, 50], [50, 80], touch);
    await waitFor(() => expect(ui.calls.place[0]?.[0].a.frame).toEqual(frame(10, 50, 200, 100)));
  });

  it('scrolls the page where nothing is selected', () => {
    const ui = mount([a, b], { selection: ['a'] });
    expect(ui.find('[data-frame="a"]')!.style.touchAction).toBe('none');
    expect(ui.handle('se')!.style.touchAction).toBe('none');
    expect(ui.box('b').style.touchAction).toBe('');
    expect(ui.root.style.touchAction).toBe('');
  });
});
