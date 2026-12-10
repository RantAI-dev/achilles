import { describe, expect, it } from 'bun:test';
import { ApiError } from '../errors';
import { FakeSocket, createFakeBrowserWs, tick } from './fakeSocket';

function setup(fetchTicket: () => Promise<string> = async () => 't1') {
  const fake = createFakeBrowserWs(fetchTicket);
  return { ws: fake.ws, delays: fake.delays, timers: fake.timers };
}

function eventFrame(id: string, type = 'message.created'): unknown {
  return {
    type: 'event',
    event: {
      id,
      type,
      occurredAt: '2026-12-10T08:00:00.000Z',
      tenantId: 'org-1',
      data: { conversationId: 'c1' },
    },
  };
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

describe('createBrowserWs resent event frames', () => {
  it('W1: an event frame received twice with the same event.id reaches a frame handler once', async () => {
    const fake = createFakeBrowserWs();
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const frame = eventFrame('ev-1');
    socket.receive(frame);
    socket.receive(frame);
    expect(frames).toEqual([frame]);
    fake.ws.disconnect();
  });

  it('W2: two event frames with different ids both reach the handler, in order', async () => {
    const fake = createFakeBrowserWs();
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const first = eventFrame('ev-1');
    const second = eventFrame('ev-2');
    socket.receive(first);
    socket.receive(second);
    expect(frames).toEqual([first, second]);
    fake.ws.disconnect();
  });

  it('W3: the same id received once before a drop and once after the reconnect reaches the handler once', async () => {
    const fake = createFakeBrowserWs();
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const frame = eventFrame('ev-1');
    socket.receive(frame);
    socket.drop();
    fake.timers[0]();
    await tick();
    expect(FakeSocket.instances.length).toBe(2);
    const reconnected = fake.socket(1);
    reconnected.open();
    await tick();
    reconnected.receive(frame);
    expect(frames).toEqual([frame]);
    fake.ws.disconnect();
  });

  it('W4: presence.changed and ready frames received twice both reach the handler twice', async () => {
    const fake = createFakeBrowserWs();
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const presence = { type: 'presence.changed', userId: 'u1', status: 'online' };
    const ready = { type: 'ready', userId: 'u1', orgId: 'org-1' };
    socket.receive(presence);
    socket.receive(presence);
    socket.receive(ready);
    socket.receive(ready);
    expect(frames).toEqual([presence, presence, ready, ready]);
    fake.ws.disconnect();
  });

  it('W5: after 1,000 newer distinct ids, the oldest id is delivered again', async () => {
    const fake = createFakeBrowserWs();
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const oldest = eventFrame('ev-oldest');
    socket.receive(oldest);
    for (let i = 1; i <= 1000; i++) {
      socket.receive(eventFrame(`ev-${i}`));
    }
    // The newest id is still remembered; the oldest has been forgotten to make room for it.
    socket.receive(eventFrame('ev-1000'));
    expect(frames).toHaveLength(1001);
    socket.receive(oldest);
    expect(frames).toHaveLength(1002);
    expect(frames[1001]).toEqual(oldest);
    fake.ws.disconnect();
  });
});
