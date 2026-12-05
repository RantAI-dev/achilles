import '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  broadcastLogout,
  desktopAlerts,
  watchLogout,
  type TrackedOsAlert,
} from '../desktopAlerts';
import { FakeBroadcastBus } from './tabBus';

class FakeNotification {
  closed = false;
  onclose: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {}
  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

function makeAlert(id: string): { alert: TrackedOsAlert; notification: FakeNotification } {
  const notification = new FakeNotification(id, { tag: id });
  return { notification, alert: { notification: notification as unknown as Notification, notificationId: id, occurredAt: '2026-12-04T09:00:00.000Z' } };
}

beforeEach(() => {
  desktopAlerts.closeAll();
});

afterEach(() => {
  desktopAlerts.closeAll();
});

describe('desktop alerts registry', () => {
  it('closeAllFor closes and forgets only that user’s alerts', () => {
    const a = makeAlert('n-a');
    const b = makeAlert('n-b');
    desktopAlerts.track('u-1', 'conv-1', a.alert);
    desktopAlerts.track('u-2', 'conv-2', b.alert);

    desktopAlerts.closeAllFor('u-1');

    expect(a.notification.closed).toBe(true);
    expect(b.notification.closed).toBe(false);
    // Forgotten: closing again does nothing.
    a.notification.close();
    desktopAlerts.closeAllFor('u-1');
    expect(b.notification.closed).toBe(false);
  });

  it('a tracked alert that closes by itself is forgotten, so a read does not close it twice', () => {
    const a = makeAlert('n-a');
    desktopAlerts.track('u-1', 'conv-1', a.alert);

    // The user dismisses it, or the browser does.
    a.notification.close();
    expect(a.notification.closed).toBe(true);

    let saw = 0;
    desktopAlerts.closeWhere('u-1', () => {
      saw += 1;
      return true;
    });
    expect(saw).toBe(0);
  });

  it('closeWhere closes only the matching alerts of that user', () => {
    const a = makeAlert('n-a');
    const b = makeAlert('n-b');
    desktopAlerts.track('u-1', 'conv-1', a.alert);
    desktopAlerts.track('u-1', 'conv-2', b.alert);

    desktopAlerts.closeWhere('u-1', (alert) => alert.notificationId === 'n-a');

    expect(a.notification.closed).toBe(true);
    expect(b.notification.closed).toBe(false);
  });

  it('a newer alert for the same stack replaces the tracked one', () => {
    const older = makeAlert('n-old');
    const newer = makeAlert('n-new');
    desktopAlerts.track('u-1', 'conv-1', older.alert);
    desktopAlerts.track('u-1', 'conv-1', newer.alert);

    desktopAlerts.closeAllFor('u-1');
    // The OS already replaced the older alert under the tag, so closing it again is skipped.
    expect(newer.notification.closed).toBe(true);
  });

  it('a logout broadcast on the presence bus reaches the other tabs, not the sender', () => {
    const bus = new FakeBroadcastBus();
    const received: unknown[] = [];
    const stop = watchLogout('u-1', (userId) => received.push(userId), {
      createChannel: (name) => bus.open(name),
    });

    broadcastLogout('u-1', { createChannel: (name) => bus.open(name) });
    expect(received).toEqual(['u-1']);

    // Another user's logout does not close this user's alerts.
    received.length = 0;
    broadcastLogout('u-2', { createChannel: (name) => bus.open(name) });
    expect(received).toEqual([]);

    stop();
    broadcastLogout('u-1', { createChannel: (name) => bus.open(name) });
    expect(received).toEqual([]);
  });

  it('a received logout message closes that user’s alerts', () => {
    const a = makeAlert('n-a');
    desktopAlerts.track('u-1', 'conv-1', a.alert);

    const bus = new FakeBroadcastBus();
    const stop = watchLogout('u-1', (userId) => desktopAlerts.closeAllFor(userId), {
      createChannel: (name) => bus.open(name),
    });

    broadcastLogout('u-1', { createChannel: (name) => bus.open(name) });
    expect(a.notification.closed).toBe(true);

    stop();
  });

  it('pagehide closes every alert of the page', () => {
    const a = makeAlert('n-a');
    const b = makeAlert('n-b');
    desktopAlerts.track('u-1', 'conv-1', a.alert);
    desktopAlerts.track('u-2', 'conv-2', b.alert);

    window.dispatchEvent(new Event('pagehide'));

    expect(a.notification.closed).toBe(true);
    expect(b.notification.closed).toBe(true);
  });
});
