import { describe, expect, it } from 'bun:test';
import type { ApiConfig } from '../config';
import { ApiError } from '../errors';
import { createFetchTransport } from '../http';
import { createAppRuntime } from '../runtime';
import { createBrowserWs, noopWs } from '../ws';
import { createDemoRuntime } from '../../demo';

function rejection(promise: Promise<unknown>): Promise<ApiError> {
  return promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (err) => {
      expect(err).toBeInstanceOf(ApiError);
      return err as ApiError;
    }
  );
}

describe('createFetchTransport edge cases', () => {
  it('ignores non-integer Retry-After headers', async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: { code: 'rate_limited', message: 'slow down', requestId: 'r1' } }),
        { status: 429, headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } }
      );
    const err = await rejection(createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'GET', path: '/v1/x' }));
    expect(err.retryAfterSeconds).toBeNull();
  });

  it('normalizes trailing slashes on baseUrl and leading slashes on path', async () => {
    const seen: string[] = [];
    const fetch = async (input: string) => {
      seen.push(input);
      return Response.json({ ok: true });
    };
    await createFetchTransport({ fetch, baseUrl: 'https://api.example.com///' }).request({
      method: 'GET',
      path: 'v1/ping',
    });
    expect(seen).toEqual(['https://api.example.com/v1/ping']);
  });

  it('checks exempt auth paths without query strings', async () => {
    let count = 0;
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: { code: 'unauthenticated', message: 'no', requestId: 'r1' } }),
        { status: 401 }
      );
    const t = createFetchTransport({ fetch, baseUrl: '', onUnauthorized: () => count++ });
    await rejection(t.request({ method: 'GET', path: '/v1/auth/me?check=1' }));
    expect(count).toBe(0);
    await rejection(t.request({ method: 'POST', path: '/v1/auth/logout' }));
    expect(count).toBe(1);
  });

  it('exempts auth paths given without a leading slash', async () => {
    let count = 0;
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: { code: 'unauthenticated', message: 'no', requestId: 'r1' } }),
        { status: 401 }
      );
    const t = createFetchTransport({ fetch, baseUrl: '', onUnauthorized: () => count++ });
    await rejection(t.request({ method: 'GET', path: 'v1/auth/me' }));
    await rejection(t.request({ method: 'POST', path: 'v1/auth/login' }));
    expect(count).toBe(0);
  });
});

class MockSocket {
  static instances: MockSocket[] = [];
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  constructor(public readonly url: string) {
    MockSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.({});
  }
  receiveRaw(data: string) {
    this.onmessage?.({ data });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createBrowserWs and noopWs edge cases', () => {
  it('backs off and keeps trying when the socket constructor throws', async () => {
    let constructed = 0;
    class ThrowingSocket {
      constructor() {
        constructed += 1;
        throw new Error('SecurityError');
      }
    }
    const scheduled: (() => void)[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const ws = createBrowserWs({
        url: 'ws://insecure.example/v1/ws',
        fetchTicket: async () => 't-ok',
        WebSocketImpl: ThrowingSocket as unknown as typeof WebSocket,
        backoff: { schedule: (fn) => scheduled.push(fn), cancel: () => {}, random: () => 0 },
      });
      ws.connect();
      await tick();
      await tick();
      expect(constructed).toBe(1);
      expect(scheduled.length).toBe(1);
      expect(unhandled).toEqual([]);
      scheduled[0]();
      await tick();
      await tick();
      expect(constructed).toBe(2);
      ws.disconnect();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('sends frames only when open, ignores malformed JSON, and supports unsubscribe', async () => {
    MockSocket.instances = [];
    const ws = createBrowserWs({
      url: 'wss://rt.example.com/v1/ws',
      fetchTicket: async () => 't-ok',
      WebSocketImpl: MockSocket as unknown as typeof WebSocket,
    });

    const frames: unknown[] = [];
    let resyncs = 0;
    const unsubFrame = ws.onFrame((f) => frames.push(f));
    const unsubResync = ws.onResync(() => resyncs++);

    ws.send({ type: 'ignored_while_idle' });
    ws.connect();
    ws.connect(); // idempotent while connecting
    await tick();

    const sock = MockSocket.instances[0];
    sock.open();
    ws.connect(); // idempotent while open
    ws.send({ type: 'presence.ping' });
    expect(sock.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'auth', ticket: 't-ok' },
      { type: 'presence.ping' },
    ]);

    sock.receiveRaw('{bad json');
    sock.receiveRaw(JSON.stringify({ type: 'resync' }));
    expect(resyncs).toBe(1);

    unsubFrame();
    unsubResync();
    sock.receiveRaw(JSON.stringify({ type: 'after_unsub' }));
    sock.receiveRaw(JSON.stringify({ type: 'resync' }));
    expect(frames).toEqual([]);
    expect(resyncs).toBe(1);

    ws.disconnect();
    expect(ws.state()).toBe('closed');
  });

  it('does not open a socket if disconnect() runs before fetchTicket resolves', async () => {
    MockSocket.instances = [];
    let resolveTicket!: (t: string) => void;
    const ws = createBrowserWs({
      url: 'wss://rt.example.com/v1/ws',
      fetchTicket: () =>
        new Promise<string>((resolve) => {
          resolveTicket = resolve;
        }),
      WebSocketImpl: MockSocket as unknown as typeof WebSocket,
    });

    ws.connect();
    ws.disconnect();
    resolveTicket('late-ticket');
    await tick();
    expect(MockSocket.instances).toHaveLength(0);
    expect(ws.state()).toBe('closed');
  });

  it('noopWs stays closed and returns callable unsubscribers', () => {
    expect(noopWs.state()).toBe('closed');
    noopWs.connect();
    noopWs.send({ type: 'ping' });
    const u1 = noopWs.onFrame(() => {});
    const u2 = noopWs.onResync(() => {});
    u1();
    u2();
    noopWs.disconnect();
    expect(noopWs.state()).toBe('closed');
  });
});

describe('createAppRuntime ws and hybrid routing', () => {
  const baseConfig: ApiConfig = {
    mode: 'demo',
    hybrid: false,
    apiBaseUrl: '',
    wsBaseUrl: 'ws://localhost:5173',
  };

  it('routes ws to demo socket in demo mode and noopWs when chat and presence are hidden in api mode', async () => {
    const demoRuntime = createAppRuntime(baseConfig, createDemoRuntime());
    expect(demoRuntime.ws.state()).toBe('idle');
    demoRuntime.ws.connect();
    // Since W1-9 the demo socket does the ticket handshake, so it opens after a turn, not at once.
    expect(demoRuntime.ws.state()).toBe('connecting');
    for (let i = 0; i < 50 && demoRuntime.ws.state() !== 'open'; i++) await new Promise((r) => setTimeout(r, 5));
    expect(demoRuntime.ws.state()).toBe('open');
    demoRuntime.ws.disconnect();
    expect(demoRuntime.ws.state()).toBe('closed');

    const apiRuntime = createAppRuntime({ ...baseConfig, mode: 'api' }, null);
    expect(apiRuntime.ws.state()).toBe('closed');
    apiRuntime.ws.connect();
    expect(apiRuntime.ws.state()).toBe('closed');
  });

  it('routes unmigrated features to demo in hybrid mode', async () => {
    const hybrid = createAppRuntime({ ...baseConfig, mode: 'api', hybrid: true }, createDemoRuntime());
    const me = await hybrid.router.forFeature('chat').request<{ user: { id: string } }>({
      method: 'GET',
      path: '/v1/auth/me',
    });
    expect(me.user.id).toBeTruthy();
  });
});
