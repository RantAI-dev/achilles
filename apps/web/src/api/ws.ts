import { isApiError } from './errors';
import { createSeenEventIds } from './seenEventIds';

export type WsState = 'idle' | 'connecting' | 'open' | 'closed';

export interface WsTransport {
  connect(): void;
  disconnect(): void;
  send(frame: object): void;
  onFrame(handler: (frame: unknown) => void): () => void;
  onResync(handler: () => void): () => void;
  state(): WsState;
}

export interface WsBackoff {
  schedule(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
  random(): number;
}

export interface BrowserWsOptions {
  url: string;
  fetchTicket: () => Promise<string>;
  WebSocketImpl?: typeof WebSocket;
  backoff?: WsBackoff;
}

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

const defaultBackoff: WsBackoff = {
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
};

/** The outbox row id of an `event` frame, or null for frames that carry none. */
function eventFrameId(frame: unknown): string | null {
  if (frame === null || typeof frame !== 'object') return null;
  const rec = frame as { type?: unknown; event?: unknown };
  if (rec.type !== 'event') return null;
  if (rec.event === null || typeof rec.event !== 'object') return null;
  const id = (rec.event as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

function isResyncFrame(frame: unknown): boolean {
  return (
    frame !== null &&
    typeof frame === 'object' &&
    (frame as { type?: unknown }).type === 'resync'
  );
}

/** No-op socket used when `presence` is hidden. */
export const noopWs: WsTransport = {
  connect() {},
  disconnect() {},
  send() {},
  onFrame() {
    return () => {};
  },
  onResync() {
    return () => {};
  },
  state() {
    return 'closed';
  },
};

/**
 * Browser WebSocket client with single-use ticket auth in the first frame and capped exponential
 * backoff with jitter on unexpected drops.
 */
export function createBrowserWs(options: BrowserWsOptions): WsTransport {
  const {
    url,
    fetchTicket,
    WebSocketImpl = globalThis.WebSocket,
    backoff = defaultBackoff,
  } = options;

  let currentState: WsState = 'idle';
  let activeSocket: WebSocket | null = null;
  let reconnectTimer: unknown = null;
  let attempt = 0;
  // Monotonic epoch invalidates in-flight ticket fetches or socket callbacks after disconnect().
  let activeEpoch = 0;

  const frameHandlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();
  // Survives reconnects and disconnect(): after a server crash the resend arrives on the new
  // socket, still carrying the event ids this closure already delivered.
  const seenEventIds = createSeenEventIds();

  function computeBackoffDelay(retryAttempt: number): number {
    const capped = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** retryAttempt);
    const jittered = Math.round(capped * (0.5 + backoff.random() / 2));
    return Math.max(BASE_BACKOFF_MS, jittered);
  }

  function scheduleReconnect(epoch: number): void {
    if (epoch !== activeEpoch || currentState === 'closed') return;
    currentState = 'connecting';
    const delay = computeBackoffDelay(attempt);
    attempt += 1;
    reconnectTimer = backoff.schedule(() => {
      reconnectTimer = null;
      if (epoch !== activeEpoch || currentState === 'closed') return;
      void openAttempt(epoch);
    }, delay);
  }

  async function openAttempt(epoch: number): Promise<void> {
    let ticket: string;
    try {
      ticket = await fetchTicket();
    } catch (err) {
      if (epoch !== activeEpoch || currentState === 'closed') return;
      if (isApiError(err) && err.status === 401) {
        currentState = 'closed';
        return;
      }
      scheduleReconnect(epoch);
      return;
    }

    if (epoch !== activeEpoch || currentState === 'closed') return;

    let socket: WebSocket;
    try {
      socket = new WebSocketImpl(url);
    } catch {
      // The constructor throws synchronously for a blocked or malformed URL; retry like a lost socket.
      scheduleReconnect(epoch);
      return;
    }
    activeSocket = socket;

    socket.onopen = () => {
      if (epoch !== activeEpoch || activeSocket !== socket || currentState === 'closed') {
        return;
      }
      currentState = 'open';
      attempt = 0;
      socket.send(JSON.stringify({ type: 'auth', ticket }));
    };

    socket.onmessage = (event) => {
      if (epoch !== activeEpoch || activeSocket !== socket) return;
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      // At-least-once delivery: a batch resent after a crash repeats its event ids in full. An id
      // counts as seen only once a frame handler takes the frame, so a frame that arrives before
      // any handler subscribed does not consume its id and its resend still reaches that handler.
      if (frameHandlers.size > 0) {
        const eventId = eventFrameId(frame);
        if (eventId !== null && seenEventIds.seen(eventId)) return;
      }
      if (isResyncFrame(frame)) {
        for (const handler of [...resyncHandlers]) {
          handler();
        }
        return;
      }
      for (const handler of [...frameHandlers]) {
        handler(frame);
      }
    };

    socket.onclose = () => {
      if (epoch !== activeEpoch || activeSocket !== socket || currentState === 'closed') {
        return;
      }
      activeSocket = null;
      scheduleReconnect(epoch);
    };
  }

  return {
    connect() {
      if (currentState === 'connecting' || currentState === 'open') return;
      if (reconnectTimer !== null) {
        backoff.cancel(reconnectTimer);
        reconnectTimer = null;
      }
      attempt = 0;
      activeEpoch += 1;
      currentState = 'connecting';
      void openAttempt(activeEpoch);
    },
    disconnect() {
      activeEpoch += 1;
      currentState = 'closed';
      if (reconnectTimer !== null) {
        backoff.cancel(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeSocket !== null) {
        const socket = activeSocket;
        activeSocket = null;
        socket.close();
      }
    },
    send(frame: object) {
      if (activeSocket !== null && currentState === 'open') {
        activeSocket.send(JSON.stringify(frame));
      }
    },
    onFrame(handler: (frame: unknown) => void) {
      frameHandlers.add(handler);
      return () => {
        frameHandlers.delete(handler);
      };
    },
    onResync(handler: () => void) {
      resyncHandlers.add(handler);
      return () => {
        resyncHandlers.delete(handler);
      };
    },
    state() {
      return currentState;
    },
  };
}
