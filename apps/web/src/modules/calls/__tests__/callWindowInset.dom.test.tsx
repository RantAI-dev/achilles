import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import {
  resetCallWindowInset,
  setCallWindowReservation,
  useCallWindowBottomInset,
  useReserveCallWindowBottom,
} from '../state/callWindowInset';

const originalInnerHeight = window.innerHeight;
const originalRect = HTMLElement.prototype.getBoundingClientRect;

beforeEach(() => {
  resetCallWindowInset();
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  // The reserved element's top edge sits 600 px down the viewport.
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { top: 600, bottom: 700, left: 0, right: 0, width: 0, height: 100, x: 0, y: 600, toJSON() {} } as DOMRect;
  };
});

afterEach(() => {
  cleanup();
  resetCallWindowInset();
  Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, configurable: true });
  HTMLElement.prototype.getBoundingClientRect = originalRect;
});

function Reader() {
  return <output data-testid="inset">{useCallWindowBottomInset()}</output>;
}

function Reserver({ active }: { active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useReserveCallWindowBottom(ref, active);
  return <div ref={ref} />;
}

function insetText(): string {
  return screen.getByTestId('inset').textContent ?? '';
}

describe('call window inset store', () => {
  it('reserves the space the element takes, plus an 8 px gap', () => {
    render(
      <>
        <Reader />
        <Reserver active />
      </>
    );
    // 800 px viewport minus the element top at 600 px, plus the 8 px gap.
    expect(insetText()).toBe('208');
  });

  it('keeps the largest reservation while several are held', () => {
    const small = {};
    const large = {};
    render(<Reader />);
    act(() => setCallWindowReservation(small, 100));
    act(() => setCallWindowReservation(large, 120));
    expect(insetText()).toBe('120');

    act(() => setCallWindowReservation(large, null));
    expect(insetText()).toBe('100');
    act(() => setCallWindowReservation(small, null));
    expect(insetText()).toBe('0');
  });

  it('clears the reservation when the element unmounts', () => {
    const view = render(
      <>
        <Reader />
        <Reserver active />
      </>
    );
    expect(insetText()).toBe('208');
    view.rerender(
      <>
        <Reader />
        <Reserver active={false} />
      </>
    );
    expect(insetText()).toBe('0');
  });

  it('reserves nothing while the element is hidden, as the phone list hides the page', () => {
    // A display: none element measures as an empty box at the top of the page.
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    };
    render(
      <>
        <Reader />
        <Reserver active />
      </>
    );
    expect(insetText()).toBe('0');
  });
});
