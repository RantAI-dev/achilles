import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';
import { resetAllStores } from '../../../store/resetRegistry';
import { useComposerHeight } from '../useComposerHeight';

describe('composerHeights reset', () => {
  interface FakeObserver {
    callback: ResizeObserverCallback;
  }
  const observers: FakeObserver[] = [];
  const RealResizeObserver = globalThis.ResizeObserver;
  let composerHeight = 138;

  class FakeResizeObserver {
    private readonly entry: FakeObserver;
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback };
      observers.push(this.entry);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      const at = observers.indexOf(this.entry);
      if (at >= 0) observers.splice(at, 1);
    }
  }

  const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

  // happy-dom has no layout, so the composer's height is stubbed.
  beforeEach(() => {
    composerHeight = 138;
    observers.length = 0;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.tagName === 'FORM') {
        return { height: composerHeight, width: 390, top: 0, left: 0, right: 390, bottom: composerHeight, x: 0, y: 0, toJSON: () => {} } as DOMRect;
      }
      return realGetBoundingClientRect.call(this);
    };
  });

  afterEach(() => {
    cleanup();
    resetAllStores();
    globalThis.ResizeObserver = RealResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = realGetBoundingClientRect;
    document.documentElement.style.removeProperty('--composer-height');
  });

  it('clears the published composer height when resetAllStores runs', () => {
    function Probe() {
      const ref = useComposerHeight();
      return <form ref={ref} />;
    }
    render(<Probe />);
    expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('138px');

    act(() => {
      resetAllStores();
    });
    expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('');
  });
});
