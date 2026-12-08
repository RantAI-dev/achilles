// Shared fixtures for the calls tests: one call between Jordan Lee and Chris Walker, a fake HTTP
// transport keyed by "METHOD /path", and a fake socket shaped like api/ws.ts.
import type { Call, CallSnapshot } from '../../../api/clients/calls';
import type { Transport, TransportRequest } from '../../../api/http';
import type { WsTransport } from '../../../api/ws';

export const JORDAN_ID = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e'; // Jordan Lee
export const CALLEE_ID = '784de967-6af3-5f40-9bb5-287dd2f528e8'; // Maya Patel, the signed-in callee
export const DM_CONVERSATION_ID = 'c-jordan-chris-dm';
export const CALL_ID = '0193c1a0-0000-7000-8000-00000000c411';
export const MEETING_ID = '0193c1a0-0000-7000-8000-00000000e411';
export const T0 = '2026-12-08T09:00:00.000Z';

/** A call as the REST API returns it, from the callee's point of view (`myState` is theirs). */
export function callOf(over: Partial<Call> = {}): Call {
  return {
    id: CALL_ID,
    meetingId: MEETING_ID,
    conversationId: DM_CONVERSATION_ID,
    initiatorId: JORDAN_ID,
    scope: 'direct',
    mediaKind: 'audio',
    state: 'ringing',
    myState: 'ringing',
    isSilent: false,
    isRingingGroup: false,
    participants: [],
    createdAt: T0,
    updatedAt: T0,
    answeredAt: null,
    endedAt: null,
    endReason: null,
    ringExpiresAt: new Date(Date.parse(T0) + 30_000).toISOString(),
    ...over,
  };
}

/** The same call as a socket frame carries it: no caller-specific fields. */
export function snapshotOf(call: Call): CallSnapshot {
  const { myState: _myState, isSilent: _isSilent, ...rest } = call;
  return rest;
}

/** A `call.*` socket frame in the shape parseCallWsFrame reads. */
export function callEventFrame(type: string, data: Record<string, unknown>): unknown {
  return { type: 'event', event: { type, data } };
}

export type FakeRoute = (req: TransportRequest) => unknown;

/** Answers each request by its "METHOD /path" key; an unknown route rejects so a test notices it. */
export function fakeTransport(routes: Record<string, FakeRoute>) {
  const requests: string[] = [];
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      const key = `${req.method} ${req.path}`;
      requests.push(key);
      const handler = routes[key];
      if (!handler) return Promise.reject(new Error(`no fake route for ${key}`));
      return Promise.resolve().then(() => handler(req) as T);
    },
  };
  return { transport, requests };
}

/** A socket with the two subscriptions the call store uses. `emit` and `resync` play the server. */
export function fakeSocket() {
  const frames = new Set<(frame: unknown) => void>();
  const resyncs = new Set<() => void>();
  const ws: Pick<WsTransport, 'onFrame' | 'onResync'> = {
    onFrame(handler) {
      frames.add(handler);
      return () => frames.delete(handler);
    },
    onResync(handler) {
      resyncs.add(handler);
      return () => resyncs.delete(handler);
    },
  };
  return {
    ws,
    emit(frame: unknown) {
      for (const handler of [...frames]) handler(frame);
    },
    resync() {
      for (const handler of [...resyncs]) handler();
    },
    subscriberCount: () => frames.size + resyncs.size,
  };
}

/** Lets queued promise callbacks run. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
