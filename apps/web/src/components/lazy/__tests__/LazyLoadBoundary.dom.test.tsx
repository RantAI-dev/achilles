import { Component, Suspense, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChunkLoadError, isChunkLoadError, lazyWithRetry } from '../../../lib/lazyLoad';
import { CallsContext, idleCallsValue, type CallsValue } from '../../../modules/calls/callsContext';
import { initialCallState } from '../../../modules/calls/state/callRing';
import { setHasActiveMeeting } from '../../../modules/meetings/state/activeMeetingStore';
import { LazyScreen } from '../../../modules/workspace/live/LazyScreen';
import { LazyLoadBoundary } from '../LazyLoadBoundary';
import { expectAbsent } from '../../../test/expectAbsent';

afterEach(() => {
  cleanup();
  setHasActiveMeeting(false);
});

const CHUNK_MESSAGE = 'Failed to fetch dynamically imported module: /assets/Page-AbC123.js';

/** A loader that fails `failures` times, then resolves a stub module. */
function flaky(failures: number) {
  let attempts = 0;
  const Stub = () => <p>Loaded module</p>;
  const load = () => {
    attempts += 1;
    return attempts <= failures
      ? Promise.reject(new Error(CHUNK_MESSAGE))
      : Promise.resolve({ default: Stub });
  };
  return { load, attempts: () => attempts };
}

function mountLazy(load: () => Promise<{ default: () => ReactNode }>, boundaryProps: object = {}) {
  const Lazy = lazyWithRetry(load);
  return render(
    <LazyLoadBoundary {...boundaryProps}>
      <Suspense fallback={<p role="status">Loading…</p>}>
        <Lazy />
      </Suspense>
    </LazyLoadBoundary>,
  );
}

describe('isChunkLoadError', () => {
  it('recognises our branded error and native chunk failures, nothing else', () => {
    expect(isChunkLoadError(new ChunkLoadError('x', { cause: new Error('y') }))).toBe(true);
    expect(new ChunkLoadError('x', { cause: 'y' }).cause).toBe('y');
    const named = new Error('nope');
    named.name = 'ChunkLoadError';
    expect(isChunkLoadError(named)).toBe(true);
    expect(isChunkLoadError(new Error(CHUNK_MESSAGE))).toBe(true);
    expect(isChunkLoadError(new Error('Loading chunk 42 failed'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for x'))).toBe(true);
    expect(isChunkLoadError(new Error('boom'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError('Failed to fetch dynamically imported module')).toBe(false);
  });
});

describe('LazyLoadBoundary', () => {
  it('shows an alert on a failed load, focuses Try again, and a retry really reloads', async () => {
    const user = userEvent.setup();
    const { load, attempts } = flaky(1);
    mountLazy(load);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load this page");
    expect(alert.textContent).toContain('Check your connection and try again.');
    const retry = screen.getByRole('button', { name: 'Try again' });
    await waitFor(() => expect(document.activeElement).toBe(retry));

    await user.click(retry);
    expect(await screen.findByText('Loaded module')).toBeTruthy();
    expect(attempts()).toBe(2);
  });

  it('does not disguise a runtime error from a loaded component as a load error', async () => {
    class Outer extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      render() {
        return this.state.failed ? <p>Outer boundary caught it</p> : this.props.children;
      }
    }
    const Boom = () => {
      throw new Error('runtime boom');
    };
    const Lazy = lazyWithRetry(() => Promise.resolve({ default: Boom }));
    render(
      <Outer>
        <LazyLoadBoundary>
          <Suspense fallback={<p role="status">Loading…</p>}>
            <Lazy />
          </Suspense>
        </LazyLoadBoundary>
      </Outer>,
    );

    expect(await screen.findByText('Outer boundary caught it')).toBeTruthy();
    expectAbsent(screen.queryByRole('alert'));
    expectAbsent(screen.queryByText(/Couldn't load/));
  });

  it('offers Reload page after a second failure when nothing live is running', async () => {
    const user = userEvent.setup();
    const onReload = mock(() => {});
    const { load } = flaky(Number.POSITIVE_INFINITY);
    mountLazy(load, { onReload });

    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('A newer version of the app may be available.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Reload page' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('hides Reload page during an active meeting and says to finish it first', async () => {
    const user = userEvent.setup();
    setHasActiveMeeting(true);
    const { load } = flaky(Number.POSITIVE_INFINITY);
    mountLazy(load, { onReload: mock(() => {}) });

    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText('A newer version may be available. Finish your call or meeting before reloading.'),
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Reload page' }));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('hides Reload page during an active call and says to finish it first', async () => {
    const user = userEvent.setup();
    const calls: CallsValue = {
      ...idleCallsValue,
      available: true,
      state: { ...initialCallState, phase: 'live', ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null },
    };
    const { load } = flaky(Number.POSITIVE_INFINITY);
    const Lazy = lazyWithRetry(load);
    render(
      <CallsContext.Provider value={calls}>
        <LazyLoadBoundary onReload={mock(() => {})}>
          <Suspense fallback={<p role="status">Loading…</p>}>
            <Lazy />
          </Suspense>
        </LazyLoadBoundary>
      </CallsContext.Provider>,
    );

    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText('A newer version may be available. Finish your call or meeting before reloading.'),
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Reload page' }));
  });

  it('clears the failure when resetKey changes, so the next module shows and returning retries', async () => {
    const user = userEvent.setup();
    const { load } = flaky(1);
    const Lazy = lazyWithRetry(load);
    const Harness = () => {
      const [page, setPage] = useState<'a' | 'b'>('a');
      return (
        <div>
          <button type="button" onClick={() => setPage('a')}>
            Go to a
          </button>
          <button type="button" onClick={() => setPage('b')}>
            Go to b
          </button>
          <LazyLoadBoundary resetKey={page}>
            <Suspense fallback={<p role="status">Loading…</p>}>
              {page === 'a' ? <Lazy /> : <p>Module B</p>}
            </Suspense>
          </LazyLoadBoundary>
        </div>
      );
    };
    render(<Harness />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Go to b' }));
    expect(await screen.findByText('Module B')).toBeTruthy();
    expectAbsent(screen.queryByRole('alert'));

    // Coming back to the failed module retries it rather than replaying its cached rejection.
    await user.click(screen.getByRole('button', { name: 'Go to a' }));
    expect(await screen.findByText('Loaded module')).toBeTruthy();
    expectAbsent(screen.queryByRole('alert'));
  });

  it('keeps unsaved form text while a compact editor fails and recovers', async () => {
    const user = userEvent.setup();
    const { load } = flaky(1);
    const Lazy = lazyWithRetry(load);
    const Harness = () => {
      const [text, setText] = useState('');
      return (
        <form onSubmit={(event) => event.preventDefault()}>
          <label>
            Note
            <input aria-label="Note" value={text} onChange={(event) => setText(event.target.value)} />
          </label>
          <LazyLoadBoundary compact label="the editor">
            <Suspense fallback={<p role="status">Loading…</p>}>
              <Lazy />
            </Suspense>
          </LazyLoadBoundary>
        </form>
      );
    };
    render(<Harness />);

    const input = screen.getByLabelText('Note') as HTMLInputElement;
    // Set directly: the boundary moves focus to Try again when the failure appears.
    fireEvent.change(input, { target: { value: 'draft text' } });
    expect(await screen.findByText("Couldn't load the editor")).toBeTruthy();
    expect(input.value).toBe('draft text');

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Loaded module')).toBeTruthy();
    expect(input.value).toBe('draft text');
  });

  it('retries when a keyed wrapper like PageEnter remounts the boundary on return, and focuses Try again if still failing', async () => {
    const user = userEvent.setup();
    const { load, attempts } = flaky(2);
    const Lazy = lazyWithRetry(load);
    const Harness = () => {
      const [page, setPage] = useState<'a' | 'b'>('a');
      return (
        <div>
          <button type="button" onClick={() => setPage('a')}>
            Go to a
          </button>
          <button type="button" onClick={() => setPage('b')}>
            Go to b
          </button>
          <div key={page}>
            <LazyLoadBoundary resetKey={page}>
              <Suspense fallback={<p role="status">Loading…</p>}>
                {page === 'a' ? <Lazy /> : <p>Module B</p>}
              </Suspense>
            </LazyLoadBoundary>
          </div>
        </div>
      );
    };
    render(<Harness />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(attempts()).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Go to b' }));
    expect(await screen.findByText('Module B')).toBeTruthy();

    // Returning remounts LazyLoadBoundary (new token), retries loader (2nd attempt fails), and focuses Try again.
    await user.click(screen.getByRole('button', { name: 'Go to a' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(attempts()).toBe(2);
    expect(document.activeElement).toBe(retry);

    // Clicking Try again succeeds on the 3rd attempt.
    await user.click(retry);
    expect(await screen.findByText('Loaded module')).toBeTruthy();
    expect(attempts()).toBe(3);
  });

  it('isolates runtime render crashes in LazyScreen without disguising them as network errors', async () => {
    const user = userEvent.setup();
    const useOld = mock(() => {});
    const CrashingEditor = () => {
      throw new TypeError('unexpected null state');
    };
    const load = () => Promise.resolve({ default: CrashingEditor });
    render(
      <div>
        <p>Shell stays alive</p>
        <LazyScreen assetId="a1" title="Sheet 1" load={load} loading="Loading…" useOld={useOld} />
      </div>,
    );

    expect(await screen.findByText('Something went wrong while showing this file.')).toBeTruthy();
    expect(screen.getByText('Shell stays alive')).toBeTruthy();
    expectAbsent(screen.queryByText(/Check your connection/));
    await user.click(screen.getByRole('button', { name: 'Use the old screen' }));
    expect(useOld).toHaveBeenCalledTimes(1);
  });

  it('shares one load attempt across two simultaneous boundaries without looping, and recovers on retry', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const Stub = () => <p>Shared editor ready</p>;
    const Lazy = lazyWithRetry(() => {
      calls += 1;
      return new Promise<{ default: typeof Stub }>((resolve, reject) => {
        setTimeout(() => {
          if (calls === 1) reject(new Error(CHUNK_MESSAGE));
          else resolve({ default: Stub });
        }, 15);
      });
    });

    render(
      <div>
        <LazyLoadBoundary compact label="the editor">
          <Suspense fallback={<p>loading-a</p>}>
            <Lazy />
          </Suspense>
        </LazyLoadBoundary>
        <LazyLoadBoundary compact label="the editor">
          <Suspense fallback={<p>loading-b</p>}>
            <Lazy />
          </Suspense>
        </LazyLoadBoundary>
      </div>,
    );

    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(calls).toBe(1);

    // Retrying one boundary loads the shared chunk; retrying the second reuses the loaded module.
    const buttons = screen.getAllByRole('button', { name: 'Try again' });
    await user.click(buttons[0]);
    expect(await screen.findByText('Shared editor ready')).toBeTruthy();
    expect(calls).toBe(2);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getAllByText('Shared editor ready')).toHaveLength(2));
    expect(calls).toBe(2);
  });
});
