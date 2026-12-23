// The browser behind `DocSyncDeps`.
import { issueDocumentTicket, readDocumentState } from '../../api/clients/docSync';
import { isApiError } from '../../api/errors';
import type { Transport } from '../../api/http';
import { createStateTurn } from './stateTurn';
import type { DocSocket, DocSyncDeps } from './types';
import { createUnsentTextStore } from './unsentText';

const TAB_CHANNEL_NAME = 'achilles.docSync.tabs';
const ABNORMAL_CLOSE = 1006;

function safeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function createBrowserTabs(): DocSyncDeps['peers'] {
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(TAB_CHANNEL_NAME);
      channel.addEventListener('message', (event: MessageEvent) => {
        if ((event.data as { type?: unknown } | null)?.type !== 'socketClosed') return;
        for (const run of [...listeners]) {
          try {
            run();
          } catch {
            // One listener failing must not skip the others.
          }
        }
      });
    } catch {
      channel = null;
    }
  }
  return {
    socketClosed() {
      try {
        channel?.postMessage({ type: 'socketClosed' });
      } catch {
        // Channel closed or unavailable.
      }
    },
    onSocketClosed(run) {
      listeners.add(run);
      return () => {
        listeners.delete(run);
      };
    },
  };
}

function createBrowserPage(): DocSyncDeps['page'] {
  return {
    online: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
    visible: () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'),
    onChange(run) {
      if (typeof window === 'undefined' && typeof document === 'undefined') return () => {};
      const handler = () => {
        run();
      };
      if (typeof window !== 'undefined') {
        window.addEventListener('online', handler);
        window.addEventListener('offline', handler);
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handler);
      }
      return () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', handler);
          window.removeEventListener('offline', handler);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handler);
        }
      };
    },
  };
}

function openBrowserSocket(wsBaseUrl: string, assetId: string): DocSocket {
  const url = `${wsBaseUrl.replace(/\/+$/, '')}/v1/crdt/${encodeURIComponent(assetId)}/ws`;
  const docSocket: DocSocket = {
    onOpen: null,
    onMessage: null,
    onClose: null,
    send() {},
    close() {},
  };

  let closed = false;
  const finish = (code: number) => {
    if (closed) return;
    closed = true;
    docSocket.onClose?.(code);
  };

  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    queueMicrotask(() => finish(ABNORMAL_CLOSE));
    return docSocket;
  }

  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (!closed) docSocket.onOpen?.();
  };
  ws.onmessage = (event: MessageEvent) => {
    if (closed) return;
    if (event.data instanceof ArrayBuffer) {
      docSocket.onMessage?.(event.data);
    } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
      void event.data.arrayBuffer().then((buffer) => {
        if (!closed) docSocket.onMessage?.(buffer);
      });
    }
  };
  ws.onclose = (event: CloseEvent) => {
    finish(event.code);
  };
  docSocket.send = (data) => {
    if (!closed) ws.send(typeof data === 'string' ? data : data.slice());
  };
  docSocket.close = () => {
    if (closed) return;
    try {
      ws.close();
    } catch {
      finish(ABNORMAL_CLOSE);
    }
  };
  return docSocket;
}

export function createBrowserDocDeps(options: { transport: Transport; wsBaseUrl: string }): DocSyncDeps {
  const { transport, wsBaseUrl } = options;
  const locks = typeof navigator !== 'undefined' && 'locks' in navigator ? (navigator.locks ?? null) : null;

  return {
    readState: (assetId, signal) => readDocumentState(transport, assetId, signal),
    fetchTicket: (assetId, signal) => issueDocumentTicket(transport, assetId, signal),
    sessionAlive: async () => {
      try {
        await transport.request<unknown>({
          method: 'GET',
          path: '/v1/auth/me',
          keepPageOnUnauthorized: true,
        });
        return true;
      } catch (err) {
        if (isApiError(err) && err.status === 401) return false;
        throw err;
      }
    },
    openSocket: (assetId) => openBrowserSocket(wsBaseUrl, assetId),
    stateTurn: createStateTurn(locks),
    clock: {
      now: () => Date.now(),
      setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
      clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
    },
    random: () => Math.random(),
    page: createBrowserPage(),
    peers: createBrowserTabs(),
    unsentText: createUnsentTextStore(safeSessionStorage()),
  };
}
