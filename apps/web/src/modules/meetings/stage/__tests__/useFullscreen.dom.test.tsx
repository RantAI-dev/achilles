import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { useFullscreen, type FullscreenControl } from '../useFullscreen';

// happy-dom has no fullscreen API, so the tests stub the document and element methods and
// dispatch `fullscreenchange` themselves.

let current: Element | null = null;
const originals = {
  fullscreenEnabledDesc: Object.getOwnPropertyDescriptor(document, 'fullscreenEnabled'),
  fullscreenElementDesc: Object.getOwnPropertyDescriptor(document, 'fullscreenElement'),
  exitFullscreen: (document as unknown as { exitFullscreen?: unknown }).exitFullscreen,
  requestFullscreen: (Element.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen,
};

let requestCalls = 0;
let exitCalls = 0;
let requestRefused = false;

function stubFullscreen(enabled: boolean) {
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => enabled });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => current });
  (document as unknown as { exitFullscreen: () => Promise<void> }).exitFullscreen = async () => {
    exitCalls += 1;
    current = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  (Element.prototype as unknown as { requestFullscreen: () => Promise<void> }).requestFullscreen = async function (
    this: Element
  ) {
    requestCalls += 1;
    if (requestRefused) throw new Error('Permissions check failed');
    current = this;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
}

function restoreFullscreen() {
  if (originals.fullscreenEnabledDesc) {
    Object.defineProperty(document, 'fullscreenEnabled', originals.fullscreenEnabledDesc);
  } else {
    delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
  }
  if (originals.fullscreenElementDesc) {
    Object.defineProperty(document, 'fullscreenElement', originals.fullscreenElementDesc);
  } else {
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
  }
  (document as unknown as { exitFullscreen?: unknown }).exitFullscreen = originals.exitFullscreen;
  (Element.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen = originals.requestFullscreen;
}

let latest: FullscreenControl | null = null;

function Harness() {
  const ref = useRef<HTMLDivElement>(null);
  latest = useFullscreen(ref);
  return (
    <div ref={ref} data-testid="stage">
      <span>{latest.isFullscreen ? 'in fullscreen' : 'windowed'}</span>
    </div>
  );
}

beforeEach(() => {
  current = null;
  requestCalls = 0;
  exitCalls = 0;
  requestRefused = false;
  latest = null;
});

afterEach(() => {
  cleanup();
  restoreFullscreen();
});

describe('useFullscreen', () => {
  it('reports supported only when document.fullscreenEnabled is true', () => {
    stubFullscreen(false);
    render(<Harness />);
    expect(latest?.supported).toBe(false);
    cleanup();

    stubFullscreen(true);
    render(<Harness />);
    expect(latest?.supported).toBe(true);
  });

  it('enters fullscreen on the element and reports it', async () => {
    stubFullscreen(true);
    render(<Harness />);
    await act(async () => {
      await latest?.enter();
    });

    expect(requestCalls).toBe(1);
    expect(current).toBe(screen.getByTestId('stage'));
    expect(latest?.isFullscreen).toBe(true);
    expect(screen.getByText('in fullscreen')).toBeTruthy();
  });

  it('exits fullscreen when fullscreenchange reports nothing fullscreen', async () => {
    stubFullscreen(true);
    render(<Harness />);
    await act(async () => {
      await latest?.enter();
    });
    await act(async () => {
      await latest?.exit();
    });

    expect(exitCalls).toBe(1);
    expect(latest?.isFullscreen).toBe(false);
  });

  it('toggles between the two states', async () => {
    stubFullscreen(true);
    render(<Harness />);
    await act(async () => {
      await latest?.toggle();
    });
    expect(latest?.isFullscreen).toBe(true);
    await act(async () => {
      await latest?.toggle();
    });
    expect(latest?.isFullscreen).toBe(false);
    expect(requestCalls).toBe(1);
    expect(exitCalls).toBe(1);
  });

  it('follows fullscreenchange from outside, such as the Escape key', () => {
    stubFullscreen(true);
    render(<Harness />);
    act(() => {
      current = screen.getByTestId('stage');
      fireEvent(document, new Event('fullscreenchange'));
    });
    expect(latest?.isFullscreen).toBe(true);

    act(() => {
      current = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    expect(latest?.isFullscreen).toBe(false);
  });

  it('stays windowed and does not throw when the browser refuses the request', async () => {
    stubFullscreen(true);
    requestRefused = true;
    render(<Harness />);
    await act(async () => {
      await expect(latest?.enter()).resolves.toBeUndefined();
    });
    expect(latest?.isFullscreen).toBe(false);
  });

  it('does nothing when fullscreen is not supported', async () => {
    stubFullscreen(false);
    const requestSpy = mock(() => Promise.resolve());
    (Element.prototype as unknown as { requestFullscreen: unknown }).requestFullscreen = requestSpy;
    render(<Harness />);
    await act(async () => {
      await latest?.enter();
    });
    expect(requestSpy).not.toHaveBeenCalled();
    expect(latest?.isFullscreen).toBe(false);
  });

  it.each([
    ['first', [true, false]],
    ['second', [false, true]],
  ])('exits fullscreen on unmount when it asked twice and the %s was refused', async (_which, refusals) => {
    stubFullscreen(true);
    const { unmount } = render(<Harness />);
    for (const refused of refusals) {
      requestRefused = refused;
      await act(async () => {
        await latest?.enter();
      });
    }
    unmount();
    await Promise.resolve();
    expect(exitCalls).toBe(1);
  });

  it('exits fullscreen when the element unmounts while it is fullscreen', async () => {
    stubFullscreen(true);
    const { unmount } = render(<Harness />);
    await act(async () => {
      await latest?.enter();
    });
    unmount();
    await Promise.resolve();
    expect(exitCalls).toBe(1);
  });
});
