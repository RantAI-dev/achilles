import { describe, expect, it } from 'bun:test';
import { screen } from '@testing-library/react';
import { page, shape, textBox } from '../../stage/__tests__/slideFixtures';
import { blank, mount, onScreen, overlay, press, slides, status } from './showHarness';

describe('which slide is shown', () => {
  it('begins where the screen is, also on a hidden slide, and says the place', () => {
    mount({ start: 's3' });
    expect(onScreen()).toEqual(['Slide 3, Backup']);
    expect(status()).toBe('Slide 3 of 4, Backup');
    expect(overlay().contains(screen.getByRole('group', { name: 'Slide 3, Backup' }))).toBe(true);
  });

  it('passes over hidden slides, ends on a black page, and one step more ends it', () => {
    const { ends } = mount();
    press('ArrowRight');
    press(' ');
    expect(onScreen()).toEqual(['Slide 4, Thanks']);
    press('n');
    expect(onScreen()).toEqual([]);
    expect(overlay().textContent).toContain('End of the show');
    expect(status()).toBe('End of the show');
    press('Backspace');
    expect(onScreen()).toEqual(['Slide 4, Thanks']);
    press('PageDown');
    expect(ends.calls).toStrictEqual([]);
    press('Enter');
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('goes by each key of next and back, and to either end', () => {
    mount();
    for (const key of ['ArrowRight', 'ArrowDown', ' ', 'Enter', 'PageDown', 'n', 'N']) {
      press('Home');
      expect([key, press(key), onScreen()]).toEqual([key, false, ['Slide 2, Agenda']]);
    }
    for (const key of ['ArrowLeft', 'ArrowUp', 'Backspace', 'PageUp', 'p', 'P']) {
      press('End');
      press(key);
      expect([key, onScreen()]).toEqual([key, ['Slide 2, Agenda']]);
    }
    press('Home');
    press('ArrowLeft');
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
  });

  it('goes to a typed number, also a hidden one', () => {
    mount();
    press('3');
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    press('Enter');
    expect(onScreen()).toEqual(['Slide 3, Backup']);
    press('9');
    press('Enter');
    expect(onScreen()).toEqual(['Slide 3, Backup']);
    // Another key in between drops the digits.
    press('1');
    press('ArrowRight');
    press('Enter');
    expect(onScreen()).toEqual([]);
  });

  it('tells each slide the audience comes to see, once, and nothing of the end or a black screen', () => {
    const told: string[] = [];
    const view = mount({ onShow: (id) => told.push(id) });
    expect(told).toStrictEqual(['s1']);
    press('ArrowRight');
    press('b');
    press('ArrowRight');
    view.change({ title: 'Renamed' });
    expect(told).toStrictEqual(['s1', 's2']);
    press('ArrowRight');
    press('ArrowRight');
    press('Backspace');
    expect(told).toStrictEqual(['s1', 's2', 's4']);
    // A slide that comes behind a black screen is told when it is seen.
    press('b');
    view.change({ slides: slides.filter((slide) => slide.id !== 's4') });
    expect(told).toStrictEqual(['s1', 's2', 's4']);
    press('x');
    expect(told).toStrictEqual(['s1', 's2', 's4', 's2']);
  });

  it('turns black or white, and the next key brings the slide back', () => {
    const { ends } = mount();
    for (const [key, colour] of [['b', 'black'], ['.', 'black'], ['w', 'white'], [',', 'white']]) {
      press(key);
      expect(blank()).toBe(colour);
      press('ArrowRight');
      expect([blank(), onScreen()]).toEqual([null, ['Slide 1, Welcome']]);
    }
    press('b');
    press('Escape');
    expect(ends.calls).toStrictEqual([undefined]);
  });

  it('ends on Escape, and lets nothing below get a key', () => {
    const below: string[] = [];
    const listen = (event: KeyboardEvent) => below.push(event.key);
    for (const node of [window, document]) node.addEventListener('keydown', listen as EventListener);
    const { ends } = mount();
    for (const key of ['ArrowRight', 'q', 'Escape']) press(key);
    press('k', { ctrlKey: true });
    expect(below).toEqual([]);
    expect(press('k', { ctrlKey: true })).toBe(true);
    expect(ends.calls).toStrictEqual([undefined]);
    for (const node of [window, document]) node.removeEventListener('keydown', listen as EventListener);
  });

  it('keeps the order it is given', () => {
    mount({ slides: [slides[3], slides[0]], start: 's4' });
    press('ArrowRight');
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
  });
});

describe('a deck that changes while it is shown', () => {
  const without = (...ids: string[]) => slides.filter((slide) => !ids.includes(slide.id));

  it('shows the change of another person at once', () => {
    const view = mount();
    view.change({
      slides: slides.map((slide) => (slide.id === 's1' ? { ...slide, name: 'Hello' } : slide)),
      page: (id) => page([shape('new', { text: textBox('Rewritten') })], { id, name: 'Hello', number: 1 }),
    });
    expect(overlay().textContent).toContain('Rewritten');
    expect(status()).toBe('Slide 1 of 4, Hello');
  });

  it('keeps the place by id, not by number', () => {
    const view = mount({ start: 's2' });
    view.change({ slides: [{ id: 's0', name: 'Cover', hidden: false }, ...slides] });
    expect(onScreen()).toEqual(['Slide 2, Agenda']);
    expect(status()).toBe('Slide 3 of 5, Agenda');
  });

  it('goes to the next live slide when the one on screen is deleted, else to the one before', () => {
    const view = mount({ start: 's2' });
    view.change({ slides: without('s2') });
    expect(onScreen()).toEqual(['Slide 4, Thanks']);
    view.change({ slides: without('s2', 's4') });
    expect(onScreen()).toEqual(['Slide 1, Welcome']);
    expect(view.ends.calls).toStrictEqual([]);
  });

  it('takes the nearest one before, past a hidden slide', () => {
    const view = mount({ start: 's4' });
    view.change({ slides: without('s4') });
    expect(onScreen()).toEqual(['Slide 2, Agenda']);
  });

  it('starts at the first shown slide when none of the old list is left', () => {
    const view = mount({ start: 's2', slides: slides.slice(0, 2) });
    view.change({
      slides: [
        { id: 's8', name: 'Spare', hidden: true },
        { id: 's9', name: 'Fresh', hidden: false },
      ],
      page: (id) => page([], { id, name: 'Fresh', number: 2 }),
    });
    expect([onScreen(), view.ends.calls]).toStrictEqual([['Slide 2, Fresh'], []]);
  });

  it('ends with a word why when no slide is left to show', () => {
    const view = mount();
    view.change({ slides: without('s1', 's2', 's4') });
    expect(view.ends.calls).toStrictEqual(['empty']);
  });
});
