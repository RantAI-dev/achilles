import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import type { Link } from '../../deck';
import { page, paragraph, runStyle, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { blank, mount, onScreen, overlay, pageOf, press, stayOnPage } from './showHarness';

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

const pass = (ms: number) => act(() => void jest.advanceTimersByTime(ms));
const slide = () => screen.getByRole('group', { name: /^Slide \d/ });
const bar = () => document.querySelector<HTMLElement>('[data-controls]')!;
const resting = () => bar().dataset.shown === 'false';
const button = (name: string) => screen.getByRole('button', { name });
const tap = (target: Element, init: object = {}) => {
  const at = { pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 200, button: 0, ...init };
  fireEvent.pointerDown(target, at);
  fireEvent.pointerUp(target, at);
  fireEvent.click(target, at);
};
const drag = (dx: number, dy: number, pointerType = 'touch') => {
  const at = { pointerId: 1, pointerType, button: 0 };
  fireEvent.pointerDown(slide(), { ...at, clientX: 300, clientY: 300 });
  fireEvent.pointerUp(slide(), { ...at, clientX: 300 + dx, clientY: 300 + dy });
};
const finger = { pointerType: 'touch' };

const linked = (link: Link) => (id: string) =>
  id === 's1'
    ? page([shape('t', { text: textBox('', { empty: false, paragraphs: [paragraph('', { runs: [{ type: 'text', text: 'Read on', style: runStyle(), link }] })] }) })], { id, number: 1, name: 'Welcome' })
    : pageOf(id);

describe('a click or a tap', () => {
  it('goes on, or brings a blank screen back', () => {
    mount();
    tap(slide());
    expect(onScreen()).toEqual(['Slide 2, Agenda']);
    press('b');
    tap(overlay());
    expect([blank(), onScreen()]).toEqual([null, ['Slide 2, Agenda']]);
    tap(overlay(), finger);
    expect(onScreen()).toEqual(['Slide 4, Thanks']);
  });

  it('opens a link of the slide instead', () => {
    mount({ page: linked({ page: 's3' }) });
    tap(screen.getByText('Read on'));
    expect(onScreen()).toEqual(['Slide 3, Backup']);
  });

  it('leaves a link to the web to the browser', () => {
    mount({ page: linked({ href: 'https://example.com/plan' }) });
    stayOnPage();
    tap(screen.getByText('Read on'));
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    expect(screen.getByRole('link', { name: 'Read on' }).getAttribute('target')).toBe('_blank');
  });

  it('goes on or back with a swipe', () => {
    mount();
    drag(-80, 10);
    fireEvent.click(slide());
    expect(onScreen()).toEqual(['Slide 2, Agenda']);
    drag(90, -10);
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    // A drag down or a drag of the mouse is no swipe.
    drag(20, 90);
    drag(-80, 0, 'mouse');
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
  });
});

describe('the bar', () => {
  it('steps, says the place and ends', () => {
    const { ends } = mount();
    expect(bar().textContent).toContain('1 / 4');
    tap(button('Next slide'));
    expect([onScreen(), bar().textContent?.includes('2 / 4')]).toEqual([['Slide 2, Agenda'], true]);
    tap(button('Previous slide'));
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    tap(button('End presenting'));
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('takes no focus from the slide with a press, and gets Enter once the keys are in it', () => {
    mount();
    expect(fireEvent.pointerDown(button('Next slide'), { button: 0 })).toBe(false);
    act(() => button('Previous slide').focus());
    expect(press('Enter')).toBe(true);
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
  });

  it('goes away at rest with the pointer, and comes back with a movement', () => {
    mount();
    pass(2999);
    expect(resting()).toBe(false);
    pass(1);
    expect([resting(), overlay().style.cursor]).toEqual([true, 'none']);
    // Keys are no movement.
    press('ArrowRight');
    expect(resting()).toBe(true);
    fireEvent.pointerMove(slide(), { pointerType: 'mouse' });
    expect([resting(), overlay().style.cursor]).toEqual([false, '']);
  });

  it('comes back with the focus, and stays while the keys are in it', () => {
    mount();
    pass(3000);
    press('Tab', {}, overlay());
    act(() => button('Next slide').focus());
    expect(resting()).toBe(false);
    pass(9000);
    expect(resting()).toBe(false);
  });

  it('stays for a finger until a tap elsewhere', () => {
    mount();
    pass(3000);
    drag(0, 60);
    pass(9000);
    expect(resting()).toBe(false);
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    tap(button('Next slide'), finger);
    pass(9000);
    expect([resting(), onScreen()]).toEqual([false, ['Slide 2, Agenda']]);
    tap(slide(), finger);
    expect([resting(), onScreen()]).toEqual([true, ['Slide 4, Thanks']]);
  });
});
