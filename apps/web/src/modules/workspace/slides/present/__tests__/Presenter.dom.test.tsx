import { describe, expect, it } from 'bun:test';
import { screen } from '@testing-library/react';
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
