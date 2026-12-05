import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import '@testing-library/react';
import type { NotificationView } from '../../../components/notifications/types';
import { notifyIncoming } from '../incomingNotify';
import { setDesktopNotifyEnabled } from '../desktopOptIn';
import { createTabPresence } from '../tabPresence';
import { FakeBroadcastBus } from './tabBus';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static instances: FakeNotification[] = [];

  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(title: string, options: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

const toastSpy = {
  custom: mock(() => 'toast-id'),
  dismiss: mock(() => {}),
} as unknown as typeof import('sonner').toast;

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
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
    occurredAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const ACTOR = { name: 'Jordan Lee', avatarUrl: null };

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    value: state,
    configurable: true,
  });
}

const realFocus = window.focus;
let focusMock: ReturnType<typeof mock>;

beforeEach(() => {
  setDesktopNotifyEnabled('user-1', true);
  FakeNotification.permission = 'default';
  FakeNotification.instances = [];
  toastSpy.custom.mockClear();
  toastSpy.dismiss.mockClear();
  setVisibility('visible');
  focusMock = mock(() => {});
  window.focus = focusMock as unknown as typeof window.focus;
});

afterEach(() => {
  setDesktopNotifyEnabled('user-1', false);
  window.focus = realFocus;
  setVisibility('visible');
});

describe('notifyIncoming', () => {
  it('shows an OS notification and no toast when the tab is hidden and permission is granted', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification(), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });

    expect(FakeNotification.instances).toHaveLength(1);
    expect(toastSpy.custom).not.toHaveBeenCalled();
    const instance = FakeNotification.instances[0];
    expect(instance.title).toBe('Jordan Lee');
    expect(instance.options.body).toBe('Hi.');
    expect(instance.options.tag).toBe('user-1:conv-1');
    expect(instance.options.icon).toBeUndefined();
    expect(instance.options.silent).toBe(false);
  });

  it('shows an in-app toast and no OS notification when the tab is visible', () => {
    FakeNotification.permission = 'granted';
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification(), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });

    expect(toastSpy.custom).toHaveBeenCalledTimes(1);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('suppresses both alert paths for a silent notification (DND)', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification({ isSilent: true }), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });

    expect(FakeNotification.instances).toHaveLength(0);
    expect(toastSpy.custom).not.toHaveBeenCalled();
  });

  it('suppresses both alert paths for a restricted notification', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification({ isRestricted: true }), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });

    expect(FakeNotification.instances).toHaveLength(0);
    expect(toastSpy.custom).not.toHaveBeenCalled();
  });

  it('falls back to the toast when the tab is hidden but permission is not granted', () => {
    FakeNotification.permission = 'default';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification(), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });

    expect(toastSpy.custom).toHaveBeenCalledTimes(1);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('clicking the OS notification focuses the window, opens the conversation, and closes it', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification(), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    });
    const instance = FakeNotification.instances[0];
    instance.onclick?.();

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(focusMock).toHaveBeenCalledTimes(1);
    expect(instance.closed).toBe(true);
  });

  it('folds the server count into the body once it passes one', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});
    const opts = {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    };

    notifyIncoming(makeNotification({ count: 2, preview: 'Latest text' }), ACTOR, onOpen, opts);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0].options.body).toBe('2 new messages · Latest text');

    notifyIncoming(makeNotification({ id: 'n-3', preview: 'Only one' }), ACTOR, onOpen, opts);
    expect(FakeNotification.instances[1].options.body).toBe('Only one');
  });

  it('falls back to the in-app toast with the same count when the OS notification constructor throws', () => {
    setVisibility('hidden');
    const onOpen = mock(() => {});
    const ThrowingNotification = Object.assign(
      function ThrowingNotification() {
        throw new Error('Notification blocked by the browser');
      },
      { permission: 'granted' as NotificationPermission }
    );

    expect(() =>
      notifyIncoming(makeNotification({ count: 2, preview: 'Latest text' }), ACTOR, onOpen, {
        NotificationCtor: ThrowingNotification as unknown as typeof Notification,
        notify: toastSpy,
        isVisible: () => false,
        hasFocus: () => false,
      })
    ).not.toThrow();

    expect(toastSpy.custom).toHaveBeenCalledTimes(1);
    const render = toastSpy.custom.mock.calls[0][0] as unknown as (id: string) => { props: Record<string, unknown> };
    // The count comes from the server, so the fallback shows it once, not incremented.
    expect(render('toast-id').props.count).toBe(2);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('keys non-chat alerts by notification id and keeps the descriptive title', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});
    const opts = {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => document.visibilityState === 'visible',
      hasFocus: () => document.visibilityState === 'visible',
    };

    notifyIncoming(
      makeNotification({ kind: 'task_assigned', target: { type: 'item', id: 'task-1', parentId: null }, preview: 'Spec review' }),
      ACTOR,
      onOpen,
      opts
    );
    // A repeated non-chat id is an update of the same notification, not a second message.
    notifyIncoming(
      makeNotification({ kind: 'task_assigned', target: { type: 'item', id: 'task-1', parentId: null }, preview: 'Spec review' }),
      ACTOR,
      onOpen,
      opts
    );

    expect(FakeNotification.instances).toHaveLength(2);
    const instance = FakeNotification.instances[0];
    expect(instance.title).toBe('Jordan Lee sent you a notification');
    expect(instance.options.tag).toBe('user-1:n-1');
    expect(instance.options.body).toBe('Spec review');
    expect(FakeNotification.instances[1].options.body).toBe('Spec review');
  });
});

describe('notifyIncoming opt-in and sibling tabs', () => {
  it('gives no OS notification to a user who did not opt in, even when permission is granted', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    // user-1 opted in; user-2 signs in on the same browser and has not.
    notifyIncoming(makeNotification({ recipientId: 'user-2' }), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => false,
      hasFocus: () => false,
    });

    expect(FakeNotification.instances).toHaveLength(0);
    expect(toastSpy.custom).toHaveBeenCalledTimes(1);
  });

  it('gives an OS notification to the user who opted in on the same browser', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification({ recipientId: 'user-1' }), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => false,
      hasFocus: () => false,
    });

    expect(FakeNotification.instances).toHaveLength(1);
    expect(toastSpy.custom).not.toHaveBeenCalled();
  });

  it('alerts an unfocused visible tab, because the user is not looking at it', () => {
    FakeNotification.permission = 'granted';
    const onOpen = mock(() => {});

    notifyIncoming(makeNotification(), ACTOR, onOpen, {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => true,
      hasFocus: () => false,
    });

    expect(FakeNotification.instances).toHaveLength(1);
    expect(toastSpy.custom).not.toHaveBeenCalled();
  });

  it('marks chat OS notifications renotify so each new message buzzes', () => {
    FakeNotification.permission = 'granted';
    setVisibility('hidden');
    notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => false,
      hasFocus: () => false,
    });
    expect((FakeNotification.instances[0].options as { renotify?: boolean }).renotify).toBe(true);
  });

  it('returns the OS notification it showed, so the caller can close it later', () => {
    FakeNotification.permission = 'granted';
    const shown = notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
      NotificationCtor: FakeNotification as unknown as typeof Notification,
      notify: toastSpy,
      isVisible: () => false,
      hasFocus: () => false,
    });
    expect(shown).toBe(FakeNotification.instances[0] as unknown as Notification);
  });

  describe('two simulated tabs', () => {
    function setup(aLocal: { visible: boolean; focused: boolean }, bLocal: { visible: boolean; focused: boolean }) {
      const bus = new FakeBroadcastBus();
      const clock = { now: 1000 };
      const tabA = createTabPresence({
        tabId: 'A', userId: 'user-1', now: () => clock.now, getLocal: () => aLocal,
        createChannel: (name) => bus.open(name), heartbeatMs: 0,
      });
      const tabB = createTabPresence({
        tabId: 'B', userId: 'user-1', now: () => clock.now, getLocal: () => bLocal,
        createChannel: (name) => bus.open(name), heartbeatMs: 0,
      });
      return { tabA, tabB, clock, aLocal, bLocal };
    }

    function alertInTabB(tabs: { siblingFocused(userId: string): boolean }) {
      FakeNotification.permission = 'granted';
      const toastB = { custom: mock(() => 'id'), dismiss: mock(() => {}) } as unknown as typeof import('sonner').toast;
      notifyIncoming(makeNotification(), ACTOR, mock(() => {}), {
        NotificationCtor: FakeNotification as unknown as typeof Notification,
        notify: toastB,
        isVisible: () => false,
        hasFocus: () => false,
        tabs,
      });
      return toastB.custom as unknown as ReturnType<typeof mock>;
    }

    it('a hidden tab shows nothing while another tab is visible and focused on the same user', () => {
      const { tabA, tabB } = setup({ visible: true, focused: true }, { visible: false, focused: false });
      const toastB = alertInTabB(tabB);

      expect(FakeNotification.instances).toHaveLength(0);
      // The visible tab shows the alert; a stale toast here would appear on the user's return.
      expect(toastB).not.toHaveBeenCalled();
      tabA.stop();
      tabB.stop();
    });

    it('a hidden tab alerts once every sibling is hidden', () => {
      const { tabA, tabB, aLocal } = setup({ visible: true, focused: true }, { visible: false, focused: false });
      aLocal.visible = false;
      aLocal.focused = false;
      tabA.announce();

      alertInTabB(tabB);
      expect(FakeNotification.instances).toHaveLength(1);
      tabA.stop();
      tabB.stop();
    });

    it('a hidden tab alerts when its sibling closed, even without a bye', () => {
      const { tabA, tabB, clock } = setup({ visible: true, focused: true }, { visible: false, focused: false });
      // A froze (no announce for longer than the stale window) without saying bye.
      clock.now += 60_000;
      alertInTabB(tabB);
      expect(FakeNotification.instances).toHaveLength(1);
      tabA.stop();
      tabB.stop();
    });
  });
});
