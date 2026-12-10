import { describe, expect, it } from 'bun:test';
import type { WsTransport } from '../ws';
import { FakeSocket, createFakeBrowserWs, tick } from './fakeSocket';

/** Mirrors runtime.ts createRoutedWs: one forwarder on the browser socket fans out to feature handlers. */
function createForwarder(browserWs: WsTransport): {
  onFrame(handler: (frame: unknown) => void): () => void;
} {
  const featureHandlers = new Set<(frame: unknown) => void>();
  browserWs.onFrame((frame) => {
    for (const handler of [...featureHandlers]) {
      handler(frame);
    }
  });
  return {
    onFrame(handler) {
      featureHandlers.add(handler);
      return () => {
        featureHandlers.delete(handler);
      };
    },
  };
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

  it('production wiring: a feature handler subscribed from the start gets an event once when it is sent twice', async () => {
    const fake = createFakeBrowserWs();
    const routed = createForwarder(fake.ws);
    const frames: unknown[] = [];
    routed.onFrame((f) => frames.push(f));
    const socket = await fake.connectAndOpen();
    const frame = eventFrame('ev-1');
    socket.receive(frame);
    socket.receive(frame);
    expect(frames).toEqual([frame]);
    fake.ws.disconnect();
  });

  it('late subscriber: dropping a resent event it never saw is intended', async () => {
    const fake = createFakeBrowserWs();
    const routed = createForwarder(fake.ws);
    const socket = await fake.connectAndOpen();
    const frame = eventFrame('ev-1');
    socket.receive(frame);
    const frames: unknown[] = [];
    routed.onFrame((f) => frames.push(f));
    // Intended: the feature loads REST state on start, which already holds this event's effect.
    socket.receive(frame);
    expect(frames).toEqual([]);
    fake.ws.disconnect();
  });

  it('no subscriber: an id that arrived with no handler is still recorded, so its resend is dropped', async () => {
    const fake = createFakeBrowserWs();
    const socket = await fake.connectAndOpen();
    const frame = eventFrame('ev-1');
    socket.receive(frame);
    const frames: unknown[] = [];
    fake.ws.onFrame((f) => frames.push(f));
    socket.receive(frame);
    expect(frames).toEqual([]);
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
