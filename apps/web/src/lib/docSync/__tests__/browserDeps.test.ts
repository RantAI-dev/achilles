import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { createBrowserDocDeps } from '../browserDeps';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static throwOnConstruct = false;

  readonly sent: (string | Uint8Array)[] = [];
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    if (FakeWebSocket.throwOnConstruct) throw new Error('blocked');
    FakeWebSocket.instances.push(this);
  }

  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') this.sent.push(data);
    else if (data instanceof ArrayBuffer) this.sent.push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1000 } as CloseEvent);
  }

  emitOpen(): void {
    this.onopen?.();
  }

  emitMessage(data: ArrayBuffer | Blob): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitClose(code: number): void {
    this.closed = true;
    this.onclose?.({ code } as CloseEvent);
  }
}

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

const origWebSocket = globalThis.WebSocket;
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
    FakeWebSocket.instances = [];
    FakeWebSocket.throwOnConstruct = false;
    FakeBroadcastChannel.channels.clear();
    lockCalls = [];
    lockTail = Promise.resolve();
    windowListeners = new Map();
    docListeners = new Map();
    online = true;
    visibilityState = 'visible';

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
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
    globalThis.WebSocket = origWebSocket;
    globalThis.BroadcastChannel = origBroadcastChannel;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
  });

  const makeTransport = (handler: (req: TransportRequest) => Promise<unknown>): Transport => ({
    request: handler as Transport['request'],
  });

  test('opens a WebSocket with arraybuffer binaryType and delivers open/message/close once', async () => {
    const deps = createBrowserDocDeps({
      transport: makeTransport(async () => ({})),
      wsBaseUrl: 'wss://app.example.com/',
    });
    const socket = deps.openSocket('doc/1');
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe('wss://app.example.com/v1/crdt/doc%2F1/ws');
    expect(ws.binaryType).toBe('arraybuffer');

    const events: string[] = [];
    const received: Uint8Array[] = [];
    const closes: number[] = [];
    socket.onOpen = () => events.push('open');
    socket.onMessage = (data) => received.push(new Uint8Array(data));
    socket.onClose = (code) => closes.push(code);

    ws.emitOpen();
    expect(events).toEqual(['open']);
    socket.send('{"type":"auth"}');
    socket.send(Uint8Array.of(1, 2, 3));
    expect(ws.sent).toEqual(['{"type":"auth"}', Uint8Array.of(1, 2, 3)]);

    ws.emitMessage(Uint8Array.of(9, 8).buffer as ArrayBuffer);
    expect(received).toEqual([Uint8Array.of(9, 8)]);

    ws.emitClose(4409);
    ws.emitClose(1006);
    expect(closes).toEqual([4409]);
  });

  test('reports abnormal close once when WebSocket constructor throws', async () => {
    FakeWebSocket.throwOnConstruct = true;
    const deps = createBrowserDocDeps({
      transport: makeTransport(async () => ({})),
      wsBaseUrl: 'wss://app.example.com',
    });
    const closes: number[] = [];
    const socket = deps.openSocket('doc-1');
    socket.onClose = (code) => closes.push(code);
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(closes).toEqual([1006]);
  });

  test('coordinates peer socketClosed notifications over BroadcastChannel and isolates listener errors', () => {
    const tabA = createBrowserDocDeps({ transport: makeTransport(async () => ({})), wsBaseUrl: 'wss://x' });
    const tabB = createBrowserDocDeps({ transport: makeTransport(async () => ({})), wsBaseUrl: 'wss://x' });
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
    const deps = createBrowserDocDeps({ transport: makeTransport(async () => ({})), wsBaseUrl: 'wss://x' });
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
      wsBaseUrl: 'wss://x',
    });

    expect(await deps.sessionAlive()).toBe(true);
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/v1/auth/me', keepPageOnUnauthorized: true });

    mode = '401';
    expect(await deps.sessionAlive()).toBe(false);

    mode = '503';
    await expect(deps.sessionAlive()).rejects.toThrow();
  });

  test('tracks online/offline and visibility changes', () => {
    const deps = createBrowserDocDeps({ transport: makeTransport(async () => ({})), wsBaseUrl: 'wss://x' });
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
