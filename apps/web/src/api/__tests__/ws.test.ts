import { describe, expect, it } from 'bun:test';
import { ApiError } from '../errors';
import { createBrowserWs } from '../ws';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readonly protocols: unknown;
  sent: string[] = [];
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;

  constructor(url: string, protocols?: unknown) {
    this.url = url;
    this.protocols = protocols;
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // Test helpers.
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '', wasClean: false });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(fetchTicket: () => Promise<string> = async () => 't1') {
  FakeSocket.instances = [];
  const delays: number[] = [];
  const timers: Array<() => void> = [];
  const ws = createBrowserWs({
    url: 'wss://rt.example.com/v1/ws',
    fetchTicket,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    backoff: {
      schedule: (fn: () => void, ms: number) => {
        delays.push(ms);
        timers.push(fn);
        return timers.length;
      },
      cancel: () => {},
      random: () => 0.5,
    },
  });
  return { ws, delays, timers };
}

describe('createBrowserWs', () => {
  it('opens the url unchanged and sends the ticket as the first frame', async () => {
    const { ws } = setup();
    ws.connect();
    await tick();
    const socket = FakeSocket.instances[0];
    expect(socket.url).toBe('wss://rt.example.com/v1/ws');
    expect(socket.url.includes('?')).toBe(false);
    socket.open();
    await tick();
    expect(socket.sent.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(socket.sent[0])).toEqual({ type: 'auth', ticket: 't1' });
    expect(ws.state()).toBe('open');
  });

  it('hands parsed frames to onFrame and resync frames to onResync', async () => {
    const { ws } = setup();
    const frames: unknown[] = [];
    let resyncs = 0;
    ws.onFrame((f) => frames.push(f));
    ws.onResync(() => resyncs++);
    ws.connect();
    await tick();
    const socket = FakeSocket.instances[0];
    socket.open();
    await tick();
    socket.receive({ type: 'message.created', data: { id: 'm1' } });
    socket.receive({ type: 'resync' });
    expect(frames).toEqual([{ type: 'message.created', data: { id: 'm1' } }]);
    expect(resyncs).toBe(1);
  });

  it('reconnects after a drop with a delay between 1 s and 30 s, and stops after disconnect()', async () => {
    const { ws, delays, timers } = setup();
    ws.connect();
    await tick();
    FakeSocket.instances[0].open();
    await tick();
    FakeSocket.instances[0].drop();
    expect(delays.length).toBe(1);
    expect(delays[0]).toBeGreaterThanOrEqual(1000);
    expect(delays[0]).toBeLessThanOrEqual(30_000);
    timers[0]();
    await tick();
    expect(FakeSocket.instances.length).toBe(2);

    ws.disconnect();
    expect(FakeSocket.instances[1].closed).toBe(true);
    expect(ws.state()).toBe('closed');
    FakeSocket.instances[1].drop();
    expect(delays.length).toBe(1);
  });

  it('never waits longer than 30 s however many drops in a row', async () => {
    const { ws, delays, timers } = setup();
    ws.connect();
    await tick();
    for (let i = 0; i < 12; i++) {
      FakeSocket.instances[FakeSocket.instances.length - 1].drop();
      timers[timers.length - 1]();
      await tick();
    }
    expect(Math.max(...delays)).toBeLessThanOrEqual(30_000);
    expect(delays[delays.length - 1]).toBeGreaterThan(delays[0]);
  });

  it('stops without opening a socket when the ticket request is refused with 401', async () => {
    const { ws, delays } = setup(async () => {
      throw new ApiError({ status: 401, code: 'unauthenticated', message: 'm' });
    });
    ws.connect();
    await tick();
    await tick();
    expect(FakeSocket.instances.length).toBe(0);
    expect(delays.length).toBe(0);
    expect(ws.state()).toBe('closed');
  });

  it('backs off and tries again when the ticket request fails for another reason', async () => {
    let calls = 0;
    const { ws, delays, timers } = setup(async () => {
      calls++;
      if (calls === 1) throw new ApiError({ status: 0, code: 'unavailable', message: 'm' });
      return 't2';
    });
    ws.connect();
    await tick();
    await tick();
    expect(FakeSocket.instances.length).toBe(0);
    expect(delays.length).toBe(1);
    timers[0]();
    await tick();
    await tick();
    expect(FakeSocket.instances.length).toBe(1);
    FakeSocket.instances[0].open();
    await tick();
    expect(JSON.parse(FakeSocket.instances[0].sent[0])).toEqual({ type: 'auth', ticket: 't2' });
  });
});
