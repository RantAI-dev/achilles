import { useEffect, useRef } from 'react';
import { useRuntime } from '../../api/RuntimeProvider';
import type { WsTransport } from '../../api/ws';
import { asRecord } from '../../lib/frameRecord';
import { registerStoreReset } from '../../store/resetRegistry';

// The page's first `ready` can land just after a view opened a moment before it; only a later
// `ready` means the socket came back and frames in between may have been lost. A store reset
// (persona switch, sign-out) starts that counting over for every mounted subscriber, not only
// for the module flag: `generation` is what a mounted hook resyncs its own `seen` against.
let readySeen = false;
let readySocket: WsTransport | null = null;
let generation = 0;

registerStoreReset(() => {
  generation += 1;
  readySeen = false;
});

/**
 * Calls `onRestored` when the socket comes back after a drop: a `ready` after the page's first,
 * or a resync (`ws.onResync`), either of which can mean frames were missed meanwhile. A hook
 * mounting after the page's first `ready` treats the next one as a reconnect, which it is: the
 * socket only sends `ready` on (re)connect.
 */
export function useConnectionRestored(onRestored: () => void): void {
  const ws = useRuntime().ws;
  const onRestoredRef = useRef(onRestored);
  onRestoredRef.current = onRestored;

  useEffect(() => {
    if (!ws) return;
    if (readySocket !== ws) {
      readySocket = ws;
      readySeen = false;
    }
    let seen = readySeen;
    let seenGeneration = generation;
    const offFrame = ws.onFrame((frame) => {
      if (asRecord(frame)?.type !== 'ready') return;
      if (seenGeneration !== generation) {
        seenGeneration = generation;
        seen = false;
      }
      if (!seen) {
        seen = true;
        readySeen = true;
        return;
      }
      onRestoredRef.current();
    });
    const offResync = ws.onResync(() => onRestoredRef.current());
    return () => {
      offFrame();
      offResync();
    };
  }, [ws]);
}
