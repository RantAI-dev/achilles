import { describe, expect, it } from 'bun:test';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { createCallStore } from '../state/callStore';
import {
  CALL_ID,
  CALLEE_ID,
  DM_CONVERSATION_ID,
  JORDAN_ID,
  T0,
  callOf,
  fakeTransport,
  flush,
  snapshotOf,
} from './callFixtures';

const CLIENT_ID = 'tab-clientid-01';
const CALL2_ID = '0193c1a0-0000-7000-8000-00000000c412';
const T1 = new Date(Date.parse(T0) + 10_000).toISOString();
const ACTIVE = 'GET /v1/calls/active';

function eventFrame(id: string, type: string, data: Record<string, unknown>): unknown {
  return { type: 'event', event: { id, type, occurredAt: T0, tenantId: 'org-1', data } };
}

interface Harness {
  socket: ReturnType<Awaited<ReturnType<typeof createFakeBrowserWs>['connectAndOpen']>>;
  fake: ReturnType<typeof createFakeBrowserWs>;
  stop: () => void;
  notifications: () => number;
  changed: Array<string | null>;
  snapshot: () => ReturnType<ReturnType<typeof createCallStore>['getSnapshot']>;
  resetCounters: () => void;
}

async function setup(): Promise<Harness> {
  const { transport } = fakeTransport({
    [ACTIVE]: () => ({ data: [], nextCursor: null }),
  });
  const fake = createFakeBrowserWs();
  const changed: Array<string | null> = [];
  let notifications = 0;
  const store = createCallStore({
    ws: fake.ws,
    transport,
    userId: CALLEE_ID,
    clientId: CLIENT_ID,
    now: () => Date.parse(T0),
    onCallChanged: (conversationId) => changed.push(conversationId),
  });
  store.subscribe(() => {
    notifications += 1;
  });
  store.start();
  const socket = await fake.connectAndOpen();
  await flush();
  return {
    socket,
    fake,
    stop: () => {
      store.stop();
      fake.ws.disconnect();
    },
    notifications: () => notifications,
    changed,
    snapshot: () => store.getSnapshot(),
    resetCounters: () => {
      notifications = 0;
      changed.length = 0;
    },
  };
}

interface Snapshot {
  phase: string;
  callId: string | null;
  callState: string | null;
  waitingId: string | null;
  silent: boolean;
  notice: string | null;
  notifications: number;
  changed: Array<string | null>;
}

function observe(h: Harness): Snapshot {
  const snap = h.snapshot();
  return {
    phase: snap.phase,
    callId: snap.call?.id ?? null,
    callState: snap.call?.state ?? null,
    waitingId: snap.waiting?.id ?? null,
    silent: snap.silent,
    notice: snap.notice,
    notifications: h.notifications(),
    changed: [...h.changed],
  };
}

/** Seeds `seedFrames`, resets counters, then runs the target frame `times` times. */
async function runOnce(
  seedFrames: unknown[],
  type: string,
  data: Record<string, unknown>,
  times: number
): Promise<Snapshot> {
  const h = await setup();
  try {
    for (const frame of seedFrames) h.socket.receive(frame);
    await tick();
    h.resetCounters();
    const frame = eventFrame('ev-resent', type, data);
    // The resend arrives after the first delivery finished — the crash-and-reconnect shape.
    for (let i = 0; i < times; i++) {
      h.socket.receive(frame);
      await tick();
    }
    return observe(h);
  } finally {
    h.stop();
  }
}

const ringingCall1 = eventFrame('ev-seed-1', 'call.ringing', {
  call: snapshotOf(callOf()),
  isSilent: false,
});
const ringingCall2 = eventFrame('ev-seed-2', 'call.ringing', {
  call: snapshotOf(callOf({ id: CALL2_ID, updatedAt: T1 })),
  isSilent: false,
});

interface ResentCase {
  type: string;
  seed: unknown[];
  data: Record<string, unknown>;
  check: (snap: Snapshot) => void;
}

const CASES: ResentCase[] = [
  {
    type: 'call.ringing',
    seed: [],
    data: { call: snapshotOf(callOf()), isSilent: false },
    check: (snap) => {
      expect(snap.phase).toBe('incoming');
      expect(snap.callId).toBe(CALL_ID);
      expect(snap.silent).toBe(false);
      expect(snap.notifications).toBe(1);
    },
  },
  {
    type: 'call.updated',
    seed: [ringingCall1],
    data: { call: snapshotOf(callOf({ state: 'active', updatedAt: T1 })) },
    check: (snap) => {
      // An incoming call stays incoming on update; only an outgoing one moves to connecting.
      expect(snap.phase).toBe('incoming');
      expect(snap.callId).toBe(CALL_ID);
      expect(snap.callState).toBe('active');
      expect(snap.notifications).toBe(1);
      expect(snap.changed).toEqual([DM_CONVERSATION_ID]);
    },
  },
  {
    type: 'call.ring_stopped',
    seed: [ringingCall1],
    data: {
      callId: CALL_ID,
      conversationId: DM_CONVERSATION_ID,
      reason: 'declined',
      answeredClientId: 'other-tab',
    },
    check: (snap) => {
      expect(snap.phase).toBe('idle');
      expect(snap.notice).toBe('answered_elsewhere');
      expect(snap.notifications).toBe(1);
      expect(snap.changed).toEqual([DM_CONVERSATION_ID]);
    },
  },
  {
    type: 'call.missed',
    seed: [ringingCall1, ringingCall2],
    data: {
      callId: CALL2_ID,
      conversationId: DM_CONVERSATION_ID,
      initiatorId: JORDAN_ID,
      mediaKind: 'audio',
    },
    check: (snap) => {
      expect(snap.phase).toBe('incoming');
      expect(snap.callId).toBe(CALL_ID);
      expect(snap.waitingId).toBeNull();
      expect(snap.notifications).toBe(1);
      expect(snap.changed).toEqual([]);
    },
  },
];

describe('call resent frames (same event.id twice changes nothing)', () => {
  for (const c of CASES) {
    it(`${c.type}: sent twice has the same effect as sent once`, async () => {
      const once = await runOnce(c.seed, c.type, c.data, 1);
      const twice = await runOnce(c.seed, c.type, c.data, 2);
      expect(twice).toEqual(once);
      c.check(twice);
    });
  }
});
