// The Door 1 colleagues for calls: they answer, decline or miss the rings the acting user starts, and a
// colleague who declined or missed calls the acting user back once. They act through the public
// `/v1/calls` routes with their own demo sessions, and never for the acting user. Only this module and
// the Door 1 runtime (index.ts) use it; the contract transport never does.
import type { DemoFetch } from '../api/demoRuntimeTypes';
import { SESSION_COOKIE } from './http';
import { directConversationBetween, PEER_CALLBACK_DELAY_MS, PEER_REPLY_DELAY_MS, PEER_TICK_MS, peerBehaviourOf } from './callPeerPersonas';
import type { ServerFrame } from './eventBus';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type PeerFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface DemoCallPeers {
  /** A new epoch after a reset: fresh sessions and listeners, and every pending reply dropped. */
  restart(actingUserId: string): void;
  /** The acting user changed. The new acting user is never answered for. */
  setActingUser(userId: string): void;
  stop(): void;
}

interface RingingFrame {
  call: { id: string; initiatorId: string; conversationId: string };
}

interface RingStoppedFrame {
  callId: string;
  reason: string;
}

/**
 * Starts the colleagues for one store. The job runner's tick runs in the same loop as the ring replies
 * (through `store.contractFixtures().advanceScheduledJobs`, the entry the contract suite drives the
 * runner through), with `advanceSeconds: 0`, so a ring that ran out is ended at the next tick.
 */
export function createDemoCallPeers(options: {
  store: DemoStore;
  fetch: PeerFetch;
  orgId: string;
  actingUserId: string;
}): DemoCallPeers {
  const { store, fetch, orgId } = options;
  let acting = options.actingUserId;
  let epoch = 0;
  let unsubscribes: Array<() => void> = [];
  const sessions = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const ringInitiators = new Map<string, string>();
  const calledBack = new Set<string>();

  function later(key: string, delayMs: number, run: () => void): void {
    if (timers.has(key)) return;
    const owned = epoch;
    const handle = setTimeout(() => {
      timers.delete(key);
      if (owned === epoch) run();
    }, delayMs);
    timers.set(key, handle);
  }

  function cancel(key: string): void {
    const handle = timers.get(key);
    if (handle === undefined) return;
    clearTimeout(handle);
    timers.delete(key);
  }

  /** A POST as the colleague's own session. A refused request (the call already ended) is simply dropped. */
  function send(userId: string, path: string, body?: unknown): void {
    const token = sessions.get(userId);
    if (!token) return;
    const headers: Record<string, string> = { cookie: `${SESSION_COOKIE}=${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    fetch(path, {
      method: 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => undefined);
  }

  function onRinging(peerId: string, data: unknown): void {
    const { call } = data as RingingFrame;
    const key = `${peerId}|${call.id}`;
    ringInitiators.set(key, call.initiatorId);
    const behaviour = peerBehaviourOf(peerId);
    if (behaviour === 'no_answer') return;
    later(key, PEER_REPLY_DELAY_MS, () => {
      // The persona may have switched to this colleague while the reply was pending.
      if (peerId === acting) return;
      if (behaviour === 'decline') {
        send(peerId, `/v1/calls/${call.id}/decline`);
      } else {
        send(peerId, `/v1/calls/${call.id}/accept`, { clientId: randomUuid() });
      }
    });
  }

  function onRingStopped(peerId: string, data: unknown): void {
    const { callId, reason } = data as RingStoppedFrame;
    const key = `${peerId}|${callId}`;
    cancel(key);
    const initiator = ringInitiators.get(key);
    ringInitiators.delete(key);
    if ((reason !== 'declined' && reason !== 'missed') || initiator !== acting) return;
    if (calledBack.has(peerId)) return;
    calledBack.add(peerId);
    later(`callback|${peerId}`, PEER_CALLBACK_DELAY_MS, () => {
      if (peerId === acting) return;
      const dm = directConversationBetween(store, peerId, acting);
      if (!dm) return;
      send(peerId, '/v1/calls', { conversationId: dm.id, mediaKind: 'audio', clientId: randomUuid() });
    });
  }

  function onFrame(peerId: string, frame: ServerFrame): void {
    // A ring to the acting user is theirs to answer, so the colleagues stay out of it.
    if (frame.type !== 'event' || peerId === acting) return;
    if (frame.event.type === 'call.ringing') onRinging(peerId, frame.event.data);
    if (frame.event.type === 'call.ring_stopped') onRingStopped(peerId, frame.event.data);
  }

  function tick(): void {
    const fixtures = store.contractFixtures();
    for (const kind of ['calls.ring_timeout', 'meetings.reap', 'calls.contact_closed', 'calls.member_deactivated']) {
      fixtures.advanceScheduledJobs({ orgId, kind, advanceSeconds: 0 }).catch(() => undefined);
    }
  }

  function restart(nextActing: string): void {
    epoch += 1;
    acting = nextActing;
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribes = [];
    for (const handle of timers.values()) clearTimeout(handle);
    timers.clear();
    ringInitiators.clear();
    calledBack.clear();
    sessions.clear();

    for (const membership of store.memberships) {
      if (membership.orgId !== orgId || membership.deactivatedAt !== null) continue;
      const peerId = membership.userId;
      const token = randomUuid();
      store.createSession(token, peerId, orgId);
      sessions.set(peerId, token);
      unsubscribes.push(store.eventBus.subscribeUser(orgId, peerId, (frame) => onFrame(peerId, frame)));
    }
  }

  restart(acting);
  const ticker = setInterval(tick, PEER_TICK_MS);
  (ticker as { unref?: () => void }).unref?.();

  return {
    restart,
    setActingUser(userId: string): void {
      acting = userId;
    },
    stop(): void {
      epoch += 1;
      clearInterval(ticker);
      for (const unsubscribe of unsubscribes) unsubscribe();
      unsubscribes = [];
      for (const handle of timers.values()) clearTimeout(handle);
      timers.clear();
    },
  };
}

/**
 * Wires the colleagues into a Door 1 fetch: a reset starts a new epoch under the default persona, and a
 * persona switch tells the colleagues who the acting user is now. Both wrap the fetch's own methods.
 */
export function attachDemoCallPeers(
  demoFetch: DemoFetch,
  store: DemoStore,
  orgId: string,
  defaultUserId: string
): DemoCallPeers {
  const peers = createDemoCallPeers({ store, fetch: demoFetch, orgId, actingUserId: defaultUserId });
  const reset = demoFetch.reset;
  const setActingUser = demoFetch.setActingUser;
  demoFetch.reset = () => {
    reset();
    peers.restart(defaultUserId);
  };
  demoFetch.setActingUser = (userId: string) => {
    setActingUser(userId);
    peers.setActingUser(userId);
  };
  return peers;
}
