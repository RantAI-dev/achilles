import type { WsState, WsTransport } from '../api/ws';

/** In-process socket used in demo mode when `presence` routes to the demo door. */
export function createDemoWs(): WsTransport {
  let currentState: WsState = 'idle';
  const frameHandlers = new Set<(frame: unknown) => void>();
  const resyncHandlers = new Set<() => void>();

  return {
    connect() {
      currentState = 'open';
    },
    disconnect() {
      currentState = 'closed';
    },
    send() {},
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
