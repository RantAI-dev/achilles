import type { DemoFetch } from '../api/demoRuntimeTypes';
import { createFetchTransport } from '../api/http';
import type { components } from '../api/schema.gen';
import { createBrowserWs, type WsTransport } from '../api/ws';
import { createContractSocketClass } from './socket';
import { DemoStore } from './store';
import { createDemoFetchWithStore } from './transport';

type WsTicketResponse = components['schemas']['WsTicketResponse'];

export interface DemoWsOptions {
  fetch?: DemoFetch;
  WebSocketImpl?: typeof WebSocket;
}

/**
 * In-process WebSocket client for Door 1 (`createBrowserWs` over `ContractSocket` bound to the
 * runtime's `DemoStore`).
 */
export function createDemoWs(options: DemoWsOptions = {}): WsTransport {
  let fetchFn = options.fetch;
  let socketClass = options.WebSocketImpl;
  if (!fetchFn || !socketClass) {
    const store = new DemoStore();
    fetchFn = fetchFn ?? createDemoFetchWithStore(store);
    socketClass = socketClass ?? createContractSocketClass(store);
  }
  const transport = createFetchTransport({ fetch: fetchFn, baseUrl: '' });
  return createBrowserWs({
    url: 'ws://demo.invalid/v1/ws',
    fetchTicket: async () => {
      const res = await transport.request<WsTicketResponse>({ method: 'POST', path: '/v1/ws-ticket' });
      return res.ticket;
    },
    WebSocketImpl: socketClass,
  });
}
