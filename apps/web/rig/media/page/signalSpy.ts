import { SignalResponse } from '@livekit/protocol';
import { CLOSED, SIGNAL, UNREADABLE } from '../wire/protocol.ts';
import { cutText, withoutSecrets } from '../wire/secrets.ts';

type Tell = (name: string, detail: Record<string, unknown>) => void;
type ReconnectFn = (...args: unknown[]) => Promise<unknown>;

function decode(data: unknown): { name: string; detail: Record<string, unknown> } {
  const frame = data instanceof ArrayBuffer ? new Uint8Array(data) : String(data);
  const message =
    typeof frame === 'string'
      ? SignalResponse.fromJson(JSON.parse(frame), { ignoreUnknownFields: true })
      : SignalResponse.fromBinary(frame);
  const json = message.toJson({ emitDefaultValues: true }) as Record<string, unknown>;
  const [name, value] = Object.entries(json)[0] ?? ['unknown', {}];
  const detail = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : { value };
  return { name, detail: withoutSecrets({ name, detail }) };
}

/**
 * Watches the signalling WebSocket of a browser room so cases can inspect raw arrival order
 * and drop only the signal socket while holding reconnect open.
 */
export function startSignalSpy(tell: Tell) {
  const Original = window.WebSocket;
  let current: WebSocket | null = null;
  let release: (() => void) | null = null;
  let savedReconnect: { client: { reconnect: ReconnectFn }; fn: ReconnectFn } | null = null;

  const Wrapped = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
    const socket = protocols === undefined ? new Original(url) : new Original(url, protocols);
    if (String(url).includes('/rtc')) {
      current = socket;
      socket.addEventListener('message', ({ data }) => {
        try {
          const { name, detail } = decode(data);
          tell(`${SIGNAL}${name}`, detail);
        } catch {
          const kind = typeof data === 'string' ? 'text' : 'bytes';
          tell(UNREADABLE, { kind, length: typeof data === 'string' ? data.length : (data as ArrayBuffer).byteLength });
        }
      });
      socket.addEventListener('close', ({ code, reason }) => {
        if (current === socket) current = null;
        tell(CLOSED, { code, reason: cutText(reason) });
      });
    }
    return socket;
  } as unknown as typeof WebSocket;
  Object.assign(Wrapped, {
    CONNECTING: Original.CONNECTING,
    OPEN: Original.OPEN,
    CLOSING: Original.CLOSING,
    CLOSED: Original.CLOSED,
    prototype: Original.prototype,
  });
  window.WebSocket = Wrapped;

  return {
    hold(room: unknown, on: boolean) {
      if (!on) {
        if (savedReconnect) {
          savedReconnect.client.reconnect = savedReconnect.fn;
          savedReconnect = null;
        }
        const done = release;
        release = null;
        done?.();
        return;
      }
      const client = (room as { engine?: { client?: { reconnect: ReconnectFn } } }).engine?.client;
      if (!client) throw new Error('room has no signal client');
      if (!savedReconnect) {
        const fn = client.reconnect;
        savedReconnect = { client, fn };
        const gate = new Promise<void>((done) => (release = done));
        client.reconnect = async (...args: unknown[]) => {
          tell('signalHeld', {});
          await gate;
          return fn.apply(client, args);
        };
      }
      current?.close(4000, 'rig-drop');
    },
    stop() {
      if (savedReconnect) {
        savedReconnect.client.reconnect = savedReconnect.fn;
        savedReconnect = null;
      }
      release?.();
      release = null;
      window.WebSocket = Original;
    },
  };
}
