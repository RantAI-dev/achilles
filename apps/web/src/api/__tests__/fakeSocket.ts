import { createBrowserWs, type WsTransport } from '../ws';

/** A WebSocket stand-in the test drives by hand: `open`, `receive` and `drop` play the server. */
export class FakeSocket {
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

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

export interface FakeBrowserWs {
  ws: WsTransport;
  delays: number[];
  timers: Array<() => void>;
  socket(index?: number): FakeSocket;
  /** Connects and opens the first socket, leaving it ready to `receive`. */
  connectAndOpen(): Promise<FakeSocket>;
}

/** A real `createBrowserWs` over FakeSocket, with manual backoff timers (`timers[i]()` reconnects). */
export function createFakeBrowserWs(
  fetchTicket: () => Promise<string> = async () => 't1'
): FakeBrowserWs {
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
  const socket = (index?: number): FakeSocket =>
    FakeSocket.instances[index ?? FakeSocket.instances.length - 1];
  return {
    ws,
    delays,
    timers,
    socket,
    async connectAndOpen() {
      ws.connect();
      await tick();
      const current = socket();
      current.open();
      await tick();
      return current;
    },
  };
}
