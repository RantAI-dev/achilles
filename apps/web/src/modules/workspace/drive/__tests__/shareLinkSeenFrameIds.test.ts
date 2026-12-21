// The transport contract the server-side coalescing relies on: the dispatcher stamps every
// delivery of one outbox row with that row's id, so the server sends at most one frame per
// person per row. A resend of the same id is dropped here; the next row's frame is not.
import { describe, expect, it } from 'bun:test';
import { createBrowserWs } from '../../../../api/ws';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  sent: string[] = [];
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('revocation frame ids on the socket', () => {
  it('delivers a coalesced hint once and still delivers the next row hint', async () => {
    FakeSocket.instances = [];
    const ws = createBrowserWs({
      url: 'wss://rt.example.com/v1/ws',
      fetchTicket: async () => 't1',
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      backoff: { schedule: () => 0, cancel: () => {}, random: () => 0.5 },
    });
    const received: unknown[] = [];
    ws.onFrame((frame) => received.push(frame));
    ws.connect();
    await tick();
    const socket = FakeSocket.instances[0]!;
    socket.open();
    const coalesced = {
      type: 'event',
      event: { id: 'row-1', type: 'permission.revoked', data: { broad: true } },
    };
    socket.receive(coalesced);
    socket.receive(coalesced);
    expect(received).toHaveLength(1);
    socket.receive({
      type: 'event',
      event: { id: 'row-2', type: 'permission.revoked', data: { assetId: 'a1' } },
    });
    expect(received).toHaveLength(2);
    ws.disconnect();
  });
});
