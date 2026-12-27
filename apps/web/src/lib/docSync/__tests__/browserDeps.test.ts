import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { createBrowserDocDeps } from '../browserDeps';
import type { DocSocket } from '../types';

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly listeners = new Set<(event: MessageEvent) => void>();

  constructor(readonly name: string) {
    let group = FakeBroadcastChannel.channels.get(name);
    if (!group) {
      group = new Set();
      FakeBroadcastChannel.channels.set(name, group);
    }
    group.add(this);
  }

  addEventListener(type: string, handler: (event: MessageEvent) => void): void {
    if (type === 'message') this.listeners.add(handler);
  }

  postMessage(data: unknown): void {
    const group = FakeBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of group) {
      if (peer === this) continue;
      for (const listener of peer.listeners) listener({ data } as MessageEvent);
    }
  }
}

const socketStandIn: DocSocket = { onOpen: null, onMessage: null, onClose: null, send() {}, close() {} };

const origBroadcastChannel = globalThis.BroadcastChannel;
const origNavigator = globalThis.navigator;
const origDocument = globalThis.document;
const origWindow = globalThis.window;

describe('createBrowserDocDeps', () => {
  let lockCalls: string[] = [];
  let lockTail: Promise<unknown> = Promise.resolve();
  let windowListeners = new Map<string, Set<() => void>>();
  let docListeners = new Map<string, Set<() => void>>();
  let online = true;
  let visibilityState: 'visible' | 'hidden' = 'visible';

  beforeEach(() => {
    FakeBroadcastChannel.channels.clear();
    lockCalls = [];
    lockTail = Promise.resolve();
    windowListeners = new Map();
    docListeners = new Map();
    online = true;
    visibilityState = 'visible';

    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;

    const fakeLocks = {
      request: (name: string, cb: () => Promise<unknown>) => {
        lockCalls.push(name);
        const next = lockTail.then(cb);
        lockTail = next.catch(() => {});
        return next;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        get onLine() {
          return online;
        },
        locks: fakeLocks,
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (type: string, fn: () => void) => {
          const set = windowListeners.get(type) ?? new Set();
          set.add(fn);
          windowListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          windowListeners.get(type)?.delete(fn);
        },
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: (type: string, fn: () => void) => {
          const set = docListeners.get(type) ?? new Set();
          set.add(fn);
          docListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        },
      },
    });
  });

  afterEach(() => {
    globalThis.BroadcastChannel = origBroadcastChannel;
    // Writable again: a test file that runs after this one in the same process may set its own.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: origNavigator });
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: origDocument });
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
  });

  const makeTransport = (handler: (req: TransportRequest) => Promise<unknown>): Transport => ({
    request: handler as Transport['request'],
  });

  test('opens the socket it is given for a document', () => {
    const asked: string[] = [];
    const deps = createBrowserDocDeps({
      transport: makeTransport(async () => ({})),
      openSocket: (assetId) => {
        asked.push(assetId);
        return socketStandIn;
      },
    });
    expect(deps.openSocket('doc/1')).toBe(socketStandIn);
    expect(asked).toEqual(['doc/1']);
  });

  test('coordinates peer socketClosed notifications over BroadcastChannel and isolates listener errors', () => {
    const tabA = createBrowserDocDeps({ transport: makeTransport(async () => ({})), openSocket: () => socketStandIn });
    const tabB = createBrowserDocDeps({ transport: makeTransport(async () => ({})), openSocket: () => socketStandIn });
    let seen = 0;
    tabB.peers.onSocketClosed(() => {
      throw new Error('listener boom');
    });
    const off = tabB.peers.onSocketClosed(() => {
      seen += 1;
    });
    tabA.peers.socketClosed();
    expect(seen).toBe(1);
    off();
    tabA.peers.socketClosed();
    expect(seen).toBe(1);
  });

  test('serializes stateTurn through navigator.locks', async () => {
    const deps = createBrowserDocDeps({ transport: makeTransport(async () => ({})), openSocket: () => socketStandIn });
    const order: string[] = [];
    let release = () => {};
    const first = deps.stateTurn(async () => {
      order.push('a-start');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push('a-end');
      return 1;
    });
    const second = deps.stateTurn(async () => {
      order.push('b-start');
      return 2;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['a-start']);
    release();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start']);
    expect(lockCalls.length).toBe(2);
  });

  test('sessionAlive returns true on ok, false on 401, and rethrows other errors', async () => {
    let mode: 'ok' | '401' | '503' = 'ok';
    const seen: TransportRequest[] = [];
    const deps = createBrowserDocDeps({
      transport: makeTransport(async (req) => {
        seen.push(req);
        if (mode === '401') throw new ApiError({ status: 401, code: 'unauthenticated', message: 'no' });
        if (mode === '503') throw new ApiError({ status: 503, code: 'unavailable', message: 'down' });
        return { user: { id: 'u-1' } };
      }),
      openSocket: () => socketStandIn,
    });

    expect(await deps.sessionAlive()).toBe(true);
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/v1/auth/me', keepPageOnUnauthorized: true });

    mode = '401';
    expect(await deps.sessionAlive()).toBe(false);

    mode = '503';
    await expect(deps.sessionAlive()).rejects.toThrow();
  });

  test('tracks online/offline and visibility changes', () => {
    const deps = createBrowserDocDeps({ transport: makeTransport(async () => ({})), openSocket: () => socketStandIn });
    expect(deps.page.online()).toBe(true);
    expect(deps.page.visible()).toBe(true);
    let changes = 0;
    const off = deps.page.onChange(() => {
      changes += 1;
    });

    online = false;
    for (const fn of windowListeners.get('offline') ?? []) fn();
    visibilityState = 'hidden';
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(deps.page.online()).toBe(false);
    expect(deps.page.visible()).toBe(false);
    expect(changes).toBe(2);

    off();
    online = true;
    for (const fn of windowListeners.get('online') ?? []) fn();
    expect(changes).toBe(2);
  });
});
