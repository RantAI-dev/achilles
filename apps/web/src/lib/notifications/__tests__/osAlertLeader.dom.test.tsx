import '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { setDesktopNotifyEnabled } from '../desktopOptIn';
import { notifyIncoming, type IncomingNotifyOptions } from '../incomingNotify';
import { createOsAlertLeader, OS_ALERT_LOCK_PREFIX, type OsAlertLeader } from '../osAlertLeader';
import { createTabPresence, TAB_PRESENCE_HEARTBEAT_MS, TAB_PRESENCE_STALE_MS } from '../tabPresence';
import { FakeLockManager } from './fakeLocks';
import { FakeBroadcastBus } from './tabBus';

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static instances: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {
    FakeNotification.instances.push(this);
  }
  close(): void {}
}

const ACTOR = { name: 'Jordan Lee', avatarUrl: null };
const LOCK_NAME = `${OS_ALERT_LOCK_PREFIX}:user-1`;

function makeNotification(): NotificationView {
  const nowIso = new Date().toISOString();
  return {
    id: 'n-1',
    recipientId: 'user-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'actor-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hi.',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: nowIso,
    createdAt: nowIso,
  };
}

function toastSpy() {
  return { custom: mock(() => 'id'), dismiss: mock(() => {}) } as unknown as typeof import('sonner').toast;
}

function toastCount(spy: ReturnType<typeof toastSpy>): number {
  return (spy.custom as unknown as ReturnType<typeof mock>).mock.calls.length;
}

/** Lets the lock manager grant queued requests. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** One tab in the background: the message reaches it through `leader` and `tabs`. */
function alertFrom(
  leader: OsAlertLeader,
  extra: Partial<IncomingNotifyOptions> = {},
  notify = toastSpy()
): void {
  notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
    NotificationCtor: FakeNotification as unknown as typeof Notification,
    notify,
    isVisible: () => false,
    hasFocus: () => false,
    leader,
    ...extra,
  });
}

beforeEach(() => {
  FakeNotification.permission = 'granted';
  FakeNotification.instances = [];
  setDesktopNotifyEnabled('user-1', true);
});

afterEach(() => {
  setDesktopNotifyEnabled('user-1', false);
});

describe('OS alert leader', () => {
  it('two hidden tabs, one message: exactly one OS notification', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks });
    leaderA.claim('user-1');
    leaderB.claim('user-1');
    await flush();

    alertFrom(leaderA);
    alertFrom(leaderB);
    expect(FakeNotification.instances).toHaveLength(1);

    leaderA.stop();
    leaderB.stop();
  });

  it('three background tabs still produce one OS notification', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leaders = ['tab-a', 'tab-b', 'tab-c'].map((tabId) =>
      createOsAlertLeader({ tabId, getLocal: hidden, locks })
    );
    for (const leader of leaders) leader.claim('user-1');
    await flush();

    for (const leader of leaders) alertFrom(leader);
    expect(FakeNotification.instances).toHaveLength(1);

    for (const leader of leaders) leader.stop();
  });

  it('three hidden tabs give one OS notification and no toast in the other two', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const ids = ['tab-a', 'tab-b', 'tab-c'];
    const leaders = ids.map((tabId) => createOsAlertLeader({ tabId, getLocal: hidden, locks }));
    for (const leader of leaders) leader.claim('user-1');
    await flush();

    const toasts = ids.map(() => toastSpy());
    leaders.forEach((leader, i) => alertFrom(leader, {}, toasts[i]));

    expect(FakeNotification.instances).toHaveLength(1);
    expect(toasts.reduce((sum, t) => sum + toastCount(t), 0)).toBe(0);

    for (const leader of leaders) leader.stop();
  });

  it('three hidden tabs, two messages more than a heartbeat apart: one OS notification each, no toast', async () => {
    const locks = new FakeLockManager();
    const clock = { now: 1000 };
    const hidden = () => ({ visible: false, focused: false });
    const ids = ['tab-a', 'tab-b', 'tab-c'];
    const leaders = ids.map((tabId) =>
      createOsAlertLeader({ tabId, getLocal: hidden, locks, now: () => clock.now })
    );
    for (const leader of leaders) leader.claim('user-1');
    await flush();

    const toasts = ids.map(() => toastSpy());
    const deliver = () => leaders.forEach((leader, i) => alertFrom(leader, {}, toasts[i]));

    deliver();
    expect(FakeNotification.instances).toHaveLength(1);

    // Well past one heartbeat: the waiting tabs must still not ask for the alert again.
    clock.now += 3 * TAB_PRESENCE_HEARTBEAT_MS;
    await flush();
    deliver();

    expect(FakeNotification.instances).toHaveLength(2);
    expect(toasts.reduce((sum, t) => sum + toastCount(t), 0)).toBe(0);

    for (const leader of leaders) leader.stop();
  });

  it('when the holder stops, the queued tab takes the lock and alerts on the next message', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks });
    leaderA.claim('user-1');
    leaderB.claim('user-1');
    await flush();
    expect(leaderB.role('user-1')).toBe('other');

    leaderA.stop();
    await flush();

    const toast = toastSpy();
    alertFrom(leaderB, {}, toast);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(toastCount(toast)).toBe(0);

    leaderB.stop();
  });

  it('hands the alert to another background tab as soon as the holder comes back, with no retry', async () => {
    const locks = new FakeLockManager();
    const local = { a: { visible: false, focused: false }, b: { visible: false, focused: false } };
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => local.a, locks });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: () => local.b, locks });
    leaderA.claim('user-1');
    leaderB.claim('user-1');
    await flush();
    expect(leaderA.role('user-1')).toBe('leader');
    expect(leaderB.role('user-1')).toBe('other');

    // The user comes back to tab A: it releases the lock and B's queued request takes it.
    local.a = { visible: true, focused: true };
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(leaderA.role('user-1')).toBe('other');
    expect(leaderB.role('user-1')).toBe('leader');

    leaderA.stop();
    leaderB.stop();
  });

  it('a queued request leaves the queue when its tab stops', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks });
    leaderA.claim('user-1');
    leaderB.claim('user-1');
    await flush();
    expect(locks.waiting(LOCK_NAME)).toBe(1);

    leaderB.stop();
    expect(locks.waiting(LOCK_NAME)).toBe(0);

    leaderA.stop();
  });

  it('a stopped leader reports pending, so its alert becomes a toast rather than silence', async () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    leader.claim('user-1');
    await flush();
    expect(leader.role('user-1')).toBe('leader');

    leader.stop();
    expect(leader.role('user-1')).toBe('pending');

    const toast = toastSpy();
    alertFrom(leader, {}, toast);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(toastCount(toast)).toBe(1);
  });

  it('without navigator.locks, the lowest tab id among the background tabs of the user alerts', () => {
    const bus = new FakeBroadcastBus();
    const hidden = () => ({ visible: false, focused: false });
    const tabA = createTabPresence({ tabId: 'tab-a', userId: 'user-1', getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    const tabB = createTabPresence({ tabId: 'tab-b', userId: 'user-1', getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks: null, siblings: () => tabA.siblings() });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks: null, siblings: () => tabB.siblings() });
    leaderA.claim('user-1');
    leaderB.claim('user-1');

    expect(leaderA.role('user-1')).toBe('leader');
    expect(leaderB.role('user-1')).toBe('other');

    alertFrom(leaderA, { tabs: tabA });
    alertFrom(leaderB, { tabs: tabB });
    expect(FakeNotification.instances).toHaveLength(1);

    tabA.stop();
    tabB.stop();
    leaderA.stop();
    leaderB.stop();
  });

  it('without navigator.locks, a throttled lower tab that was heard within the presence window still blocks', () => {
    const bus = new FakeBroadcastBus();
    const clock = { now: 1000 };
    const hidden = () => ({ visible: false, focused: false });
    const tabA = createTabPresence({ tabId: 'tab-a', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    const tabB = createTabPresence({ tabId: 'tab-b', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    // tab-a was heard at t=1000. Throttling can delay its heartbeat well past 2 s, so at t=4000
    // it is still a live peer, and tab-b must not also alert.
    clock.now = 4000;
    expect(tabB.siblings().map((p) => p.tabId)).toEqual(['tab-a']);
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks: null, now: () => clock.now, siblings: () => tabB.siblings() });
    leaderB.claim('user-1');
    expect(leaderB.role('user-1')).toBe('other');

    tabA.stop();
    tabB.stop();
    leaderB.stop();
  });

  it('without navigator.locks, a lower tab id silent past the presence window does not block', () => {
    const bus = new FakeBroadcastBus();
    const clock = { now: 1000 };
    const hidden = () => ({ visible: false, focused: false });
    const tabA = createTabPresence({ tabId: 'tab-a', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    const tabB = createTabPresence({ tabId: 'tab-b', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    // tab-a was heard at t=1000 and then went quiet. Past the 6 s window it is treated as gone.
    clock.now = 1000 + TAB_PRESENCE_STALE_MS + 1000;
    expect(tabB.siblings()).toEqual([]);
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks: null, now: () => clock.now, siblings: () => tabB.siblings() });
    leaderB.claim('user-1');
    expect(leaderB.role('user-1')).toBe('leader');

    tabA.stop();
    tabB.stop();
    leaderB.stop();
  });

  it('a frame that arrives before the lock grant produces a toast, not silence', () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    leader.claim('user-1');
    // No flush: the grant has not arrived yet.
    const notify = toastSpy();
    alertFrom(leader, {}, notify);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(toastCount(notify)).toBe(1);
    leader.stop();
  });

  it('a request that fails without an abort is retried by the next alert', async () => {
    const real = new FakeLockManager();
    let calls = 0;
    const flaky = {
      request: (name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, callback: (lock: unknown) => Promise<void> | void) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error('lock service unavailable'));
        return real.request(name, options, callback);
      },
    };
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => ({ visible: false, focused: false }), locks: flaky });
    leader.claim('user-1');
    await flush();
    expect(calls).toBe(1);

    expect(leader.role('user-1')).toBe('pending');
    expect(calls).toBe(2);
    await flush();
    expect(leader.role('user-1')).toBe('leader');
    leader.stop();
  });

  it('releases the lock on pagehide and takes it again on a persisted pageshow', async () => {
    const locks = new FakeLockManager();
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => ({ visible: false, focused: false }), locks });
    leader.claim('user-1');
    await flush();
    expect(locks.isHeld(LOCK_NAME)).toBe(true);

    window.dispatchEvent(new Event('pagehide'));
    await flush();
    expect(locks.isHeld(LOCK_NAME)).toBe(false);

    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);
    await flush();
    expect(locks.isHeld(LOCK_NAME)).toBe(true);

    leader.stop();
    await flush();
    expect(locks.isHeld(LOCK_NAME)).toBe(false);
  });

  it('does not alert for a user other than the one it claimed', async () => {
    const locks = new FakeLockManager();
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => ({ visible: false, focused: false }), locks });
    leader.claim('user-2');
    await flush();
    expect(leader.role('user-1')).toBe('other');
    leader.stop();
  });
});
