// A document socket over a WebSocket, or over a class that stands for one (the demo door's).
import type { DocSocket } from '../lib/docSync/types';

export type DocSocketClass = new (url: string) => WebSocket;

const ABNORMAL_CLOSE = 1006;

export function openDocSocket(url: string, WebSocketImpl: DocSocketClass = WebSocket): DocSocket {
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
    ws = new WebSocketImpl(url);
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
