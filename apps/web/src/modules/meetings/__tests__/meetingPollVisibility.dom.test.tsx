import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { environmentManager, focusManager, timeoutManager, type TimeoutProvider } from '@tanstack/query-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { useMeetingDetail } from '../../../api/queries/useMeetings';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../demo';

const POLL_MS = 100;
const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';

interface IntervalRecord {
  id: number;
  delay: number;
  callback: () => void;
}

let activeIntervals: IntervalRecord[] = [];
let nextTimerId = 0;

const nativeProvider: TimeoutProvider = {
  setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as number,
  clearTimeout: (timeoutId) => globalThis.clearTimeout(timeoutId as unknown as Parameters<typeof clearTimeout>[0]),
  setInterval: (callback, delay) => globalThis.setInterval(callback, delay) as unknown as number,
  clearInterval: (intervalId) => globalThis.clearInterval(intervalId as unknown as Parameters<typeof clearInterval>[0]),
};

function manualProvider(): TimeoutProvider {
  return {
    setTimeout: (callback, delay) => {
      const id = ++nextTimerId;
      const timer = globalThis.setTimeout(() => {
        activeIntervals = activeIntervals.filter((record) => record.id !== id);
        callback();
      }, delay);
      void timer;
      return id;
    },
    clearTimeout: () => {},
    setInterval: (callback, delay) => {
      const id = ++nextTimerId;
      activeIntervals.push({ id, delay, callback });
      return id;
    },
    clearInterval: (intervalId) => {
      activeIntervals = activeIntervals.filter((record) => record.id !== intervalId);
    },
  };
}

beforeEach(() => {
  activeIntervals = [];
  environmentManager.setIsServer(() => false);
  focusManager.setFocused(true);
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  timeoutManager.setTimeoutProvider(manualProvider());
});

afterEach(() => {
  cleanup();
  timeoutManager.setTimeoutProvider(nativeProvider);
  focusManager.setFocused(undefined);
  environmentManager.setIsServer(() => typeof window === 'undefined' || 'Deno' in globalThis);
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 40; index += 1) {
    await Promise.resolve();
  }
}

describe('meeting detail poll visibility', () => {
  it('polls while visible, pauses while hidden and resumes when visible', async () => {
    const demo = createDemoRuntime();
    const getCalls = { count: 0 };
    const originalFetch = demo.fetch;
    demo.fetch = Object.assign(
      (path: string, init?: RequestInit) => {
        if (path.startsWith('/v1/meetings/') && (init?.method ?? 'GET') === 'GET') {
          getCalls.count += 1;
        }
        return originalFetch(path, init);
      },
      originalFetch
    ) as typeof originalFetch;

    demo.fetch.setActingUser(ALEX_ID);
    const createdRes = await demo.fetch('/v1/meetings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Visible Poll', kind: 'scheduled', participantIds: [] }),
    });
    const created = (await createdRes.json()) as { id: string };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await qc.fetchQuery({
      queryKey: meetingKeys.detail(0, created.id),
      queryFn: async () => (await demo.fetch(`/v1/meetings/${created.id}`)).json(),
    });

    // The demo runtime carries the router; this probe isolates the real query and poll wiring
    // from the heavier full-module render, so a manually fired poll tick is deterministic.
    const { createAppRuntime } = await import('../../../api/runtime');
    const runtime = createAppRuntime(
      { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
      demo
    );

    const Probe: React.FC = () => {
      const detail = useMeetingDetail(created.id, { pollMs: POLL_MS });
      return <span data-testid="poll-status">{detail.data?.status ?? 'loading'}</span>;
    };

    await act(async () => {
      render(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <Probe />
          </RuntimeProvider>
        </QueryClientProvider>
      );
      await flushMicrotasks();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId('poll-status').textContent).toBe('idle');
    const afterMount = getCalls.count;
    const pollTick = activeIntervals.find((record) => record.delay === POLL_MS);
    expect(pollTick).toBeTruthy();

    await act(async () => {
      pollTick!.callback();
      await flushMicrotasks();
    });
    expect(getCalls.count).toBeGreaterThan(afterMount);

    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMicrotasks();
    });
    expect(activeIntervals.filter((record) => record.delay === POLL_MS)).toHaveLength(0);

    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMicrotasks();
    });
    const resumedTick = activeIntervals.find((record) => record.delay === POLL_MS);
    expect(resumedTick).toBeTruthy();
    const beforeResume = getCalls.count;
    await act(async () => {
      resumedTick!.callback();
      await flushMicrotasks();
    });
    expect(getCalls.count).toBeGreaterThan(beforeResume);
  });
});
