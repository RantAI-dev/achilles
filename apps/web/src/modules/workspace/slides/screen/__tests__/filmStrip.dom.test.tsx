import { describe, expect, it } from 'bun:test';
import { act, createEvent, fireEvent } from '@testing-library/react';
import { mount, other, room, served, slideIds, slidesOf, viewOf } from './support';

const four = () => room(slidesOf(4));

describe('choosing slides', () => {
  it('takes a click, a range with Shift and single ones with Ctrl or Cmd', async () => {
    const view = await mount(four());
    fireEvent.click(view.options()[1]);
    expect([view.open(), view.chosen()]).toStrictEqual([2, [2]]);
    fireEvent.click(view.options()[3], { shiftKey: true });
    expect(view.chosen()).toStrictEqual([2, 3, 4]);
    fireEvent.click(view.options()[2], { ctrlKey: true });
    expect(view.chosen()).toStrictEqual([2, 4]);
    fireEvent.click(view.options()[0], { metaKey: true });
    expect(view.chosen()).toStrictEqual([1, 2, 4]);
  });

  it('goes with the arrows, Home and End, and grows with Shift', async () => {
    const view = await mount(four());
    fireEvent.click(view.options()[0]);
    view.key('ArrowDown');
    expect([view.open(), view.chosen()]).toStrictEqual([2, [2]]);
    expect(document.activeElement === view.options()[1]).toBe(true);
    view.key('End', { shiftKey: true });
    expect(view.chosen()).toStrictEqual([2, 3, 4]);
    view.key('Home');
    expect([view.open(), view.chosen()]).toStrictEqual([1, [1]]);
  });

  it('goes to another slide where scrolling there answers with a promise', async () => {
    const real = HTMLElement.prototype.scrollIntoView;
    // Newer browsers do, and an effect that hands the answer to React takes the editor down.
    HTMLElement.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as typeof real;
    try {
      const view = await mount(four());
      fireEvent.click(view.options()[1]);
      fireEvent.click(view.options()[2]);
      expect(view.open()).toBe(3);
    } finally {
      HTMLElement.prototype.scrollIntoView = real;
    }
  });
});

describe('what is done with slides', () => {
  it('adds one after this one with Enter, chosen and scrolled to', async () => {
    const view = await mount(four());
    const before = slideIds(view.h);
    const seen: string[] = [];
    const real = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      seen.push(this.dataset.slide ?? '');
    };
    try {
      fireEvent.click(view.options()[1]);
      view.key('Enter');
      await view.settle();
    } finally {
      HTMLElement.prototype.scrollIntoView = real;
    }
    const after = slideIds(view.h);
    expect([after.length, view.open(), view.chosen()]).toStrictEqual([5, 3, [3]]);
    expect([after[0], after[1], after[3]]).toStrictEqual([before[0], before[1], before[2]]);
    expect(seen.at(-1)).toBe(after[2]);
  });

  it('moves the chosen ones with Ctrl and the arrows, and says so', async () => {
    const view = await mount(four());
    const [a, b, c, d] = slideIds(view.h);
    fireEvent.click(view.options()[2]);
    view.key('ArrowUp', { ctrlKey: true });
    await view.settle();
    expect(slideIds(view.h)).toStrictEqual([a, c, b, d]);
    expect(view.open()).toBe(2);
    expect(view.find('[data-announce]').textContent).toContain('moved');
    view.key('ArrowDown', { ctrlKey: true });
    await view.settle();
    expect(slideIds(view.h)).toStrictEqual([a, b, c, d]);
  });

  it('moves them by dragging, with a line where they go', async () => {
    const view = await mount(four());
    const [a, b, c, d] = slideIds(view.h);
    const types: string[] = [];
    const dataTransfer = { types, setData: (type: string) => void types.push(type) };
    fireEvent.dragStart(view.options()[0], { dataTransfer });
    // Without a layout every slide is at 0, so a pointer at 5 is below its middle. The test
    // window drops the pointer's place from a drag event, so it is set by hand.
    const over = createEvent.dragOver(view.options()[2], { dataTransfer });
    Object.defineProperty(over, 'clientY', { value: 5 });
    fireEvent(view.options()[2], over);
    expect(view.options().map((option) => option.dataset.drop)).toStrictEqual([undefined, undefined, undefined, 'before']);
    fireEvent.drop(view.options()[2], { dataTransfer });
    await view.settle();
    expect(slideIds(view.h)).toStrictEqual([b, c, a, d]);
    expect(view.find('[data-drop]') === null).toBe(true);
  });

  it('has the same in its menu, with Hide and Show and a sign on a hidden slide', async () => {
    const view = await mount(four());
    const pick = async (name: string) => {
      await act(async () => void fireEvent.contextMenu(view.options()[1]));
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      expect(items.map((item) => item.textContent)).toContain('Make a copy');
      await act(async () => void fireEvent.click(items.find((item) => item.textContent === name)!));
      await view.settle();
    };
    const hidden = () => served(view.h, (model) => model.slides().map((slide) => slide.hidden));
    await pick('Hide');
    expect(hidden()).toStrictEqual([false, true, false, false]);
    expect(view.options()[1].querySelector('[data-hidden]') === null).toBe(false);
    expect(view.options()[1].getAttribute('aria-label')).toContain('hidden');
    await pick('Show');
    expect(hidden()).toStrictEqual([false, false, false, false]);
  });

  it('draws only the thumbnails near the visible part of 500 slides', async () => {
    const restore = viewOf(12);
    try {
      const view = await mount(room(slidesOf(500)));
      expect(view.options()).toHaveLength(500);
      expect(view.options().filter((option) => option.querySelector('[aria-hidden="true"][inert]')).length).toBe(12);
    } finally {
      restore();
    }
  });

  it('keeps a place to stand when somebody else removes the slide that had the focus', async () => {
    const view = await mount(four());
    const bea = await other(view.h);
    fireEvent.click(view.options()[1]);
    const gone = slideIds(view.h)[1];
    await bea.does((model) => void model.actions.deleteSlides([gone]));
    await view.settle();
    expect([view.options().length, view.open()]).toStrictEqual([3, 2]);
    expect(document.activeElement === view.options()[1]).toBe(true);
  });
});
