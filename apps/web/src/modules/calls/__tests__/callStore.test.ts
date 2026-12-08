import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError } from '../../../api/errors';
import { createCallStore, type CallStore } from '../state/callStore';
import {
  CALL_ID,
  CALLEE_ID,
  DM_CONVERSATION_ID,
  JORDAN_ID,
  T0,
  callEventFrame,
  callOf,
  fakeSocket,
  fakeTransport,
  flush,
  snapshotOf,
  type FakeRoute,
} from './callFixtures';

const CLIENT_ID = 'tab-clientid-01';
const ACCEPT = `POST /v1/calls/${CALL_ID}/accept`;
const DECLINE = `POST /v1/calls/${CALL_ID}/decline`;
const ACTIVE = 'GET /v1/calls/active';

function conflict(): never {
  throw new ApiError({ status: 409, code: 'call_already_answered', message: 'Answered elsewhere.' });
}

function setup(routes: Record<string, FakeRoute> = {}, active: unknown[] = []) {
  let activeCalls = active;
  let clock = Date.parse(T0);
  const socket = fakeSocket();
  const { transport, requests } = fakeTransport({
    [ACTIVE]: () => ({ data: activeCalls, nextCursor: null }),
    ...routes,
  });
  const conversationsChanged: Array<string | null> = [];
  const errors: unknown[] = [];
  const store: CallStore = createCallStore({
    ws: socket.ws,
    transport,
    userId: CALLEE_ID,
    clientId: CLIENT_ID,
    now: () => clock,
    onCallChanged: (conversationId) => conversationsChanged.push(conversationId),
    onError: (err) => errors.push(err),
  });
  return {
    store,
    socket,
    requests,
    conversationsChanged,
    errors,
    setActive(calls: unknown[]) {
      activeCalls = calls;
    },
    setClock(ms: number) {
      clock = ms;
    },
  };
}

const started: CallStore[] = [];
afterEach(() => {
  for (const store of started.splice(0)) store.stop();
});

function begin(...args: Parameters<typeof setup>) {
  const env = setup(...args);
  started.push(env.store);
  return env;
}

describe('callStore frames and reconcile', () => {
  it('sends every call frame through the reducer', async () => {
    const env = begin();
    env.store.start();
    await flush();
    expect(env.store.getSnapshot().phase).toBe('idle');

    env.socket.emit(callEventFrame('call.ringing', { call: snapshotOf(callOf()), isSilent: false }));

    const snap = env.store.getSnapshot();
    expect(snap.phase).toBe('incoming');
    expect(snap.call?.id).toBe(CALL_ID);
    expect(snap.silent).toBe(false);
  });

  it('reconciles on creation, on a ready frame, and on a resync', async () => {
    const env = begin();
    env.setActive([callOf()]);
    env.store.start();
    await flush();
    expect(env.store.getSnapshot().phase).toBe('incoming');

    env.setActive([]);
    env.socket.emit({ type: 'ready', userId: CALLEE_ID, orgId: 'org' });
    await flush();
    expect(env.store.getSnapshot().phase).toBe('idle');

    env.setActive([callOf({ state: 'active', myState: 'joined', answeredAt: T0 })]);
    env.socket.resync();
    await flush();
    expect(env.store.getSnapshot().phase).toBe('rejoinable');
    expect(env.requests.filter((r) => r === ACTIVE)).toHaveLength(3);
  });

  it('invalidates the conversation on call.updated and call.ring_stopped', async () => {
    const env = begin();
    env.store.start();
    await flush();
    env.socket.emit(callEventFrame('call.updated', { call: snapshotOf(callOf({ state: 'active' })) }));
    env.socket.emit(callEventFrame('call.ring_stopped', { callId: CALL_ID, conversationId: DM_CONVERSATION_ID, reason: 'declined', answeredClientId: null }));
    expect(env.conversationsChanged).toEqual([DM_CONVERSATION_ID, DM_CONVERSATION_ID]);
  });
});

describe('callStore mutations', () => {
  it('a competing accept (409 call_already_answered) gives accept_conflict', async () => {
    const env = begin({ [ACCEPT]: conflict }, [callOf()]);
    env.store.start();
    await flush();

    await env.store.accept(CALL_ID);

    const snap = env.store.getSnapshot();
    expect(snap.phase).toBe('idle');
    expect(snap.notice).toBe('answered_elsewhere');
    expect(env.errors).toHaveLength(0);
  });

  it('any other failed mutation reports the error and refetches the active list', async () => {
    const env = begin(
      {
        [DECLINE]: () => {
          throw new ApiError({ status: 500, code: 'internal', message: 'boom' });
        },
      },
      [callOf()]
    );
    env.store.start();
    await flush();
    const before = env.requests.filter((r) => r === ACTIVE).length;

    await env.store.decline(CALL_ID);

    expect(env.errors).toHaveLength(1);
    expect(env.requests.filter((r) => r === ACTIVE).length).toBe(before + 1);
  });

  it('owned call ids grow only on a successful start or accept, never on a reconcile', async () => {
    const env = begin({ [ACCEPT]: () => callOf({ state: 'active', myState: 'joined', answeredAt: T0 }) }, [callOf()]);
    env.store.start();
    await flush();
    expect(env.store.getSnapshot().ownedCallIds).toEqual([]);

    await env.store.accept(CALL_ID, { audioOnly: true });

    const snap = env.store.getSnapshot();
    expect(snap.ownedCallIds).toEqual([CALL_ID]);
    expect(snap.audioOnlyCallIds).toEqual([CALL_ID]);
  });

  it('a successful start owns the call it created', async () => {
    const env = begin({
      'POST /v1/calls': () => callOf({ myState: 'joined', initiatorId: CALLEE_ID }),
    });
    env.store.start();
    await flush();

    const call = await env.store.startCall(DM_CONVERSATION_ID, 'audio');

    expect(call?.id).toBe(CALL_ID);
    expect(env.store.getSnapshot().ownedCallIds).toEqual([CALL_ID]);
    expect(env.store.getSnapshot().phase).toBe('outgoing');
  });
});

describe('callStore local expiry', () => {
  it('reconciles once when the ring is locally expired, then every 5 s while the phase is unchanged', async () => {
    const env = begin({}, [callOf()]);
    env.store.start();
    await flush();
    const expiry = Date.parse(callOf().ringExpiresAt!);
    const listed = () => env.requests.filter((r) => r === ACTIVE).length;
    const base = listed();

    env.setClock(expiry + 4_999);
    env.store.checkExpiry();
    await flush();
    expect(listed()).toBe(base);

    env.setClock(expiry + 5_000);
    env.store.checkExpiry();
    await flush();
    expect(listed()).toBe(base + 1);

    env.setClock(expiry + 6_000);
    env.store.checkExpiry();
    await flush();
    expect(listed()).toBe(base + 1);

    env.setClock(expiry + 10_000);
    env.store.checkExpiry();
    await flush();
    expect(listed()).toBe(base + 2);
  });
});

describe('callStore after stop', () => {
  it('ignores a late response that lands after stop', async () => {
    let release: (call: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const env = begin({ [ACCEPT]: () => pending }, [callOf()]);
    env.store.start();
    await flush();

    const accepting = env.store.accept(CALL_ID);
    env.store.stop();
    release(callOf({ state: 'active', myState: 'joined', answeredAt: T0 }));
    await accepting;
    await flush();

    const snap = env.store.getSnapshot();
    expect(snap.phase).toBe('incoming');
    expect(snap.ownedCallIds).toEqual([]);
  });

  it('drops the socket subscriptions and the expiry check', async () => {
    const env = begin({}, [callOf()]);
    env.store.start();
    await flush();
    env.store.stop();
    expect(env.socket.subscriberCount()).toBe(0);
  });
});
