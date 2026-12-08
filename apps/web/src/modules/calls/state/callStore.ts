// The store behind the calls UI: it feeds one tab's ring and call state (callRing.ts) from the socket,
// from the responses to its own mutations and from GET /v1/calls/active. It listens on the socket and
// never connects or disconnects it. The server ends calls; the tab only follows.
import {
  acceptCall,
  cancelCall,
  declineCall,
  leaveCall,
  listActiveCalls,
  startCall,
  type Call,
  type CallMediaKind,
} from '../../../api/clients/calls';
import { isApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import type { WsTransport } from '../../../api/ws';
import {
  initialCallState,
  parseCallWsFrame,
  reduceCall,
  ringLocallyExpired,
  type CallAction,
  type CallTabContext,
  type CallTabState,
} from './callRing';

export const EXPIRY_TICK_MS = 1_000;
/** After a locally expired ring, reconcile at most this often while the phase does not change. */
export const EXPIRY_BACKOFF_MS = 5_000;

export interface CallStoreDeps {
  ws: Pick<WsTransport, 'onFrame' | 'onResync'>;
  transport: Transport;
  userId: string;
  clientId: string;
  now?: () => number;
  /** The conversation of a `call.updated` or `call.ring_stopped` frame; chat refetches its `activeCall`. */
  onCallChanged?: (conversationId: string | null) => void;
  /** A mutation failed for a reason other than a competing accept. */
  onError?: (err: unknown) => void;
}

export interface CallStoreSnapshot extends CallTabState {
  /** Calls this tab started or accepted. Only these join the media on their own (R2). */
  ownedCallIds: readonly string[];
  /** Calls this tab accepted with "audio only"; the dock keeps the camera off for them (R6). */
  audioOnlyCallIds: readonly string[];
  /** Set by Rejoin. The dock joins this call's media once per nonce, without accepting (R3). */
  rejoinRequest: { callId: string; nonce: number } | null;
}

export interface CallStore {
  getSnapshot(): CallStoreSnapshot;
  subscribe(listener: () => void): () => void;
  /** Subscribes to the socket, starts the expiry check and reconciles. */
  start(): void;
  /** Unsubscribes and drops every response still in flight. */
  stop(): void;
  refresh(): Promise<void>;
  /** Runs once a second while ringing; exposed so a test can run it at a chosen time. */
  checkExpiry(): void;
  startCall(conversationId: string, mediaKind: CallMediaKind): Promise<Call | null>;
  accept(callId: string, opts?: { audioOnly?: boolean }): Promise<Call | null>;
  decline(callId: string): Promise<void>;
  cancel(callId: string): Promise<void>;
  leave(callId: string): Promise<void>;
  rejoin(): void;
  mediaConnected(callId: string): void;
  dismiss(): void;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** The conversation a call frame names: `data.call.conversationId`, or `data.conversationId`. */
function frameConversationId(frame: unknown): string | null {
  const data = recordOf(recordOf(frame)?.event)?.data;
  const record = recordOf(data);
  const fromCall = recordOf(record?.call)?.conversationId;
  const id = typeof fromCall === 'string' ? fromCall : record?.conversationId;
  return typeof id === 'string' ? id : null;
}

function isReadyFrame(frame: unknown): boolean {
  return recordOf(frame)?.type === 'ready';
}

export function createCallStore(deps: CallStoreDeps): CallStore {
  const now = deps.now ?? (() => Date.now());
  const ctx: CallTabContext = { userId: deps.userId, clientId: deps.clientId };
  const listeners = new Set<() => void>();

  let tab: CallTabState = initialCallState;
  let owned: readonly string[] = [];
  let audioOnly: readonly string[] = [];
  let rejoinRequest: CallStoreSnapshot['rejoinRequest'] = null;
  let snapshot: CallStoreSnapshot = build();

  let running = false;
  // Bumped by stop(), so a response that arrives after stop() never changes the state.
  let generation = 0;
  let unsubscribers: Array<() => void> = [];
  let tick: ReturnType<typeof setInterval> | null = null;
  let expiryKey: string | null = null;
  let lastExpiryFetch = 0;

  function build(): CallStoreSnapshot {
    return { ...tab, ownedCallIds: owned, audioOnlyCallIds: audioOnly, rejoinRequest };
  }

  function emit(): void {
    snapshot = build();
    for (const listener of [...listeners]) listener();
  }

  function dispatch(action: CallAction): void {
    const next = reduceCall(tab, action, ctx);
    if (next === tab) return;
    tab = next;
    emit();
  }

  function isLive(gen: number): boolean {
    return running && gen === generation;
  }

  function addOwned(callId: string, isAudioOnly: boolean): void {
    if (!owned.includes(callId)) owned = [...owned, callId];
    if (isAudioOnly && !audioOnly.includes(callId)) audioOnly = [...audioOnly, callId];
  }

  async function refresh(): Promise<void> {
    const gen = generation;
    try {
      const calls = await listActiveCalls(deps.transport);
      if (isLive(gen)) dispatch({ type: 'reconcile', calls });
    } catch {
      // A failed background refetch keeps the last known state; the next frame or tick asks again.
    }
  }

  function checkExpiry(): void {
    const call = tab.call;
    if (!running || !call || (tab.phase !== 'incoming' && tab.phase !== 'outgoing')) {
      expiryKey = null;
      return;
    }
    const at = now();
    if (!ringLocallyExpired(call, at)) return;
    const key = `${call.id}:${tab.phase}`;
    if (key === expiryKey && at - lastExpiryFetch < EXPIRY_BACKOFF_MS) return;
    expiryKey = key;
    lastExpiryFetch = at;
    void refresh();
  }

  function onFrame(frame: unknown): void {
    if (!running) return;
    if (isReadyFrame(frame)) {
      void refresh();
      return;
    }
    const action = parseCallWsFrame(frame);
    if (!action) return;
    dispatch(action);
    if (action.type === 'updated' || action.type === 'ring_stopped') {
      deps.onCallChanged?.(frameConversationId(frame));
    }
  }

  function failMutation(gen: number, err: unknown): void {
    if (!isLive(gen)) return;
    deps.onError?.(err);
    void refresh();
  }

  async function startCallAction(conversationId: string, mediaKind: CallMediaKind): Promise<Call | null> {
    const gen = generation;
    try {
      const call = await startCall(deps.transport, { conversationId, mediaKind, clientId: deps.clientId });
      if (!isLive(gen)) return null;
      addOwned(call.id, false);
      dispatch({ type: 'started', call });
      return call;
    } catch (err) {
      failMutation(gen, err);
      return null;
    }
  }

  async function acceptAction(callId: string, opts?: { audioOnly?: boolean }): Promise<Call | null> {
    const gen = generation;
    try {
      const call = await acceptCall(deps.transport, callId, deps.clientId);
      if (!isLive(gen)) return null;
      addOwned(call.id, opts?.audioOnly === true);
      dispatch({ type: 'accepted', call });
      return call;
    } catch (err) {
      if (!isLive(gen)) return null;
      if (isApiError(err, 'call_already_answered')) {
        dispatch({ type: 'accept_conflict', callId });
      } else {
        failMutation(gen, err);
      }
      return null;
    }
  }

  async function endAction(callId: string, request: (t: Transport, id: string) => Promise<Call>): Promise<void> {
    const gen = generation;
    try {
      const call = await request(deps.transport, callId);
      if (!isLive(gen)) return;
      // A waiting call has no slot in the reducer's `local_end` path, so it leaves through ring_stopped.
      if (tab.waiting?.id === callId) {
        dispatch({ type: 'ring_stopped', callId, answeredClientId: null, reason: 'declined' });
      }
      dispatch({ type: 'local_end', call });
    } catch (err) {
      failMutation(gen, err);
    }
  }

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start() {
      if (running) return;
      running = true;
      unsubscribers = [
        deps.ws.onFrame(onFrame),
        deps.ws.onResync(() => {
          if (running) void refresh();
        }),
      ];
      tick = setInterval(checkExpiry, EXPIRY_TICK_MS);
      void refresh();
    },

    stop() {
      if (!running) return;
      running = false;
      generation += 1;
      for (const off of unsubscribers) off();
      unsubscribers = [];
      if (tick !== null) clearInterval(tick);
      tick = null;
      expiryKey = null;
    },

    refresh,
    checkExpiry,
    startCall: startCallAction,
    accept: acceptAction,
    decline: (callId) => endAction(callId, declineCall),
    cancel: (callId) => endAction(callId, cancelCall),
    leave: (callId) => endAction(callId, leaveCall),

    rejoin() {
      if (!running || !tab.call) return;
      rejoinRequest = { callId: tab.call.id, nonce: (rejoinRequest?.nonce ?? 0) + 1 };
      emit();
    },

    mediaConnected(callId) {
      dispatch({ type: 'media_connected', callId });
    },

    dismiss() {
      dispatch({ type: 'dismiss' });
    },
  };
}
