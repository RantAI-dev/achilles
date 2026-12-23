// The demo door's document socket, `/v1/crdt/{assetId}/ws` in process (docs/realtime.md, "Document
// socket").
import { createContractSocketClass, type ContractSocketOptions } from './socket';
import type { DemoStore } from './store';

/** The part that brings yjs, the room and the codec; the socket imports it after it has opened. */
export type DocRoomModule = typeof import('./docRoom');

export interface DemoDocSocketOptions {
  /** Time for the auth frame. 10 seconds, as the server. */
  authTimeoutMs?: number;
  /** Time for the HELLO after the auth frame. 10 seconds, as the server. */
  helloTimeoutMs?: number;
  /** Stands in for the import of the room, so a test can hold it back or make it fail. */
  loadRoom?: () => Promise<DocRoomModule>;
}

const DOC_SOCKET_PATH = /^\/v1\/crdt\/[^/]+\/ws$/;

export function createDemoDocSocketClass(store: DemoStore, options: DemoDocSocketOptions = {}): typeof WebSocket {
  class DemoDocSocket {
    constructor() {
      void store;
      void options;
      throw new Error('not built');
    }
  }
  return DemoDocSocket as unknown as typeof WebSocket;
}

/** The demo's one socket class: a document path gets the document socket, any other `/v1/ws`'s. */
export function createDemoSocketClass(store: DemoStore, options: DemoDocSocketOptions = {}): typeof WebSocket {
  const Gateway = createContractSocketClass(store) as unknown as new (url: string, opts?: ContractSocketOptions) => WebSocket;
  const Document = createDemoDocSocketClass(store, options) as unknown as typeof Gateway;
  const pick = function (url: string, opts?: ContractSocketOptions): WebSocket {
    const path = new URL(url, 'http://demo.invalid').pathname;
    return DOC_SOCKET_PATH.test(path) ? new Document(url, opts) : new Gateway(url, opts);
  };
  return pick as unknown as typeof WebSocket;
}
