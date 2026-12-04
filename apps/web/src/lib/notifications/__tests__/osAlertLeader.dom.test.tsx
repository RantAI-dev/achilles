import '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { setDesktopNotifyEnabled } from '../desktopOptIn';
import { notifyIncoming, type IncomingNotifyOptions } from '../incomingNotify';
import { createOsAlertLeader, OS_ALERT_LOCK_PREFIX, type OsAlertLeader } from '../osAlertLeader';
import { createTabPresence } from '../tabPresence';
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

/** Lets the lock manager grant queued requests. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** One tab in the background: the message reaches it through `leader` and `tabs`. */
function alertFrom(
  leader: OsAlertLeader,
  extra: Partial<IncomingNotifyOptions> = {}
): void {
  notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
    NotificationCtor: FakeNotification as unknown as typeof Notification,
    notify: toastSpy(),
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
    leaders.forEach((leader, i) => {
      notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
        NotificationCtor: FakeNotification as unknown as typeof Notification,
        notify: toasts[i],
        isVisible: () => false,
        hasFocus: () => false,
        leader,
      });
    });

    expect(FakeNotification.instances).toHaveLength(1);
    const toastCount = toasts.reduce(
      (sum, t) => sum + (t.custom as unknown as ReturnType<typeof mock>).mock.calls.length,
      0
    );
    expect(toastCount).toBe(0);

    for (const leader of leaders) leader.stop();
  });

  it('hands the alert to another background tab when the user focuses the one holding the lock', async () => {
    const locks = new FakeLockManager();
    const clock = { now: 1000 };
    const local = { a: { visible: false, focused: false }, b: { visible: false, focused: false } };
    const leaderA = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => local.a, locks, now: () => clock.now, retryMs: 2000 });
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: () => local.b, locks, now: () => clock.now, retryMs: 2000 });
    leaderA.claim('user-1');
    leaderB.claim('user-1');
    await flush();
    expect(leaderA.role('user-1')).toBe('leader');
    expect(leaderB.role('user-1')).toBe('other');

    // The user comes back to tab A: it releases the lock. B retries once its wait is over.
    local.a = { visible: true, focused: true };
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(leaderA.role('user-1')).toBe('other');
    clock.now += 2000;
    expect(leaderB.role('user-1')).toBe('pending');
    await flush();
    expect(leaderB.role('user-1')).toBe('leader');

    leaderA.stop();
    leaderB.stop();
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

  it('a frame that arrives before the lock grant produces a toast, not silence', () => {
    const locks = new FakeLockManager();
    const hidden = () => ({ visible: false, focused: false });
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: hidden, locks });
    leader.claim('user-1');
    // No flush: the grant has not arrived yet.
    const notify = toastSpy();
    notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify,
      isVisible: () => false,
      hasFocus: () => false,
      leader,
    });
    expect(FakeNotification.instances).toHaveLength(0);
    expect((notify.custom as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(1);
    leader.stop();
  });

  it('a request that fails without an abort is retried by the next alert', async () => {
    const real = new FakeLockManager();
    let calls = 0;
    const flaky = {
      request: (name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<void> | void) => {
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
    const name = `${OS_ALERT_LOCK_PREFIX}:user-1`;
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => ({ visible: false, focused: false }), locks });
    leader.claim('user-1');
    await flush();
    expect(locks.isHeld(name)).toBe(true);

    window.dispatchEvent(new Event('pagehide'));
    await flush();
    expect(locks.isHeld(name)).toBe(false);

    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);
    await flush();
    expect(locks.isHeld(name)).toBe(true);

    leader.stop();
    await flush();
    expect(locks.isHeld(name)).toBe(false);
  });

  it('does not alert for a user other than the one it claimed', async () => {
    const locks = new FakeLockManager();
    const leader = createOsAlertLeader({ tabId: 'tab-a', getLocal: () => ({ visible: false, focused: false }), locks });
    leader.claim('user-2');
    await flush();
    expect(leader.role('user-1')).toBe('other');
    leader.stop();
  });

  it('without navigator.locks, a lower tab id that has been silent for over one heartbeat does not block', () => {
    const bus = new FakeBroadcastBus();
    const clock = { now: 1000 };
    const hidden = () => ({ visible: false, focused: false });
    const tabA = createTabPresence({ tabId: 'tab-a', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    const tabB = createTabPresence({ tabId: 'tab-b', userId: 'user-1', now: () => clock.now, getLocal: hidden, createChannel: (n) => bus.open(n), heartbeatMs: 0 });
    // tab-a was heard at t=1000 and then went quiet; at t=4000 it is past one heartbeat (2 s)
    // but still inside the 6 s presence window.
    clock.now = 4000;
    expect(tabB.siblings().map((p) => p.tabId)).toEqual(['tab-a']);
    const leaderB = createOsAlertLeader({ tabId: 'tab-b', getLocal: hidden, locks: null, now: () => clock.now, siblings: () => tabB.siblings() });
    leaderB.claim('user-1');
    expect(leaderB.role('user-1')).toBe('leader');

    tabA.stop();
    tabB.stop();
    leaderB.stop();
  });
});
