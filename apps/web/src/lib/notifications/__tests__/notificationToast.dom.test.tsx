import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast, Toaster } from 'sonner';
import type { NotificationView } from '../../../components/notifications/types';
import { notifyIncoming } from '../incomingNotify';
import { showNotificationToast } from '../notificationToast';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'user-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'actor-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hey there',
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

function renderToaster() {
  // pauseWhenPageIsHidden became sonner v2's built-in behavior, so there is no prop to set:
  // the timer already pauses whenever the document is hidden.
  render(
    <Toaster position="bottom-right" visibleToasts={3} closeButton />
  );
}

function toastCount(): number {
  return document.querySelectorAll('[data-sonner-toast]').length;
}

// Sonner publishes adds and removals on timers: adds flush on a setTimeout(0), removals leave
// the DOM after the ~400ms exit animation, so every assertion here must wait.
async function waitForToastCount(count: number): Promise<void> {
  await waitFor(() => {
    expect(toastCount()).toBe(count);
  }, { timeout: 5000 });
}

beforeEach(async () => {
  // Sonner's ToastState is module-global and outlives the per-test DOM: drop leftover toasts
  // so a dismissed id from one test cannot bleed into the next.
  toast.dismiss();
  await new Promise((resolve) => setTimeout(resolve, 50));
  document.body.innerHTML = '';
});

// Several tests above end with live toasts (they only assert the toast is on screen). The
// per-test DOM reset cannot see sonner's module-global state, so those toasts would be
// replayed as live toasts into the next file's Toaster. Dismissing marks them inactive,
// which keeps them out of getActiveToasts without needing a mounted Toaster.
afterAll(() => {
  toast.dismiss();
});

describe('the live chat notification toast', () => {
  it('shows the sender name, the snippet, and clicking it opens the conversation', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    renderToaster();

    showNotificationToast(makeNotification({ preview: 'Meet at 10?' }), ACTOR, onOpen);

    const toastBody = await screen.findByTestId('notification-toast');
    expect(screen.getByTestId('notification-toast-name').textContent).toBe('Jordan Lee');
    expect(screen.getByTestId('notification-toast-snippet').textContent).toBe('Meet at 10?');

    await user.click(screen.getByTestId('notification-toast-name'));
    expect(toastBody).toBeTruthy();
    expect(onOpen).toHaveBeenCalledTimes(1);
    await waitForToastCount(0);
  });

  it('updates one toast in place per conversation with the latest snippet and the server count', async () => {
    const onOpen = mock(() => {});
    const isVisible = () => true;
    renderToaster();

    notifyIncoming(
      makeNotification({ id: 'n-1', preview: 'First ping' }),
      ACTOR,
      onOpen,
      { isVisible }
    );
    notifyIncoming(
      // The server folds both messages into one open group and reports the group's count.
      makeNotification({ id: 'n-2', preview: 'Latest text', count: 2 }),
      ACTOR,
      onOpen,
      { isVisible }
    );
    await waitForToastCount(1);

    expect(screen.getByTestId('notification-toast-name').textContent).toBe('Jordan Lee');
    expect(screen.getByTestId('notification-toast-snippet').textContent).toBe('Latest text');
    expect(screen.getByTestId('notification-toast-count').textContent).toBe('2 new messages');
  });

  it('stacks one toast per conversation for messages in two conversations', async () => {
    const onOpen = mock(() => {});
    const isVisible = () => true;
    renderToaster();

    notifyIncoming(
      makeNotification({ id: 'n-1', target: { type: 'conversation', id: 'conv-1', parentId: null }, preview: 'From Jordan' }),
      ACTOR,
      onOpen,
      { isVisible }
    );
    notifyIncoming(
      makeNotification({ id: 'n-2', target: { type: 'conversation', id: 'conv-2', parentId: null } }),
      { name: 'Maya Patel', avatarUrl: null },
      onOpen,
      { isVisible }
    );
    await waitForToastCount(2);

    const snippets = screen.getAllByTestId('notification-toast-snippet');
    expect(snippets).toHaveLength(2);
    expect(snippets.some((el) => el.textContent === 'From Jordan')).toBe(true);
    expect(screen.getAllByTestId('notification-toast-name').some((el) => el.textContent === 'Maya Patel')).toBe(true);
  });

  it('suffixes the channel label for channel conversations', async () => {
    const onOpen = mock(() => {});
    renderToaster();

    showNotificationToast(
      makeNotification({ kind: 'chat_mention' }),
      ACTOR,
      onOpen,
      { resolveConversationLabel: () => '#Product Team' }
    );
    await screen.findByTestId('notification-toast');

    expect(screen.getByTestId('notification-toast-name').textContent).toBe('Jordan Lee');
    expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain('#Product Team');
  });

  it('dismisses from the close control without opening the conversation', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    renderToaster();

    showNotificationToast(makeNotification(), ACTOR, onOpen);
    await screen.findByTestId('notification-toast');

    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(onOpen).not.toHaveBeenCalled();
    await waitForToastCount(0);
  });

  it.each(['{Enter}', ' '])('dismisses from the keyboard close control on %p without opening', async (key) => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    renderToaster();

    showNotificationToast(makeNotification(), ACTOR, onOpen);
    await screen.findByTestId('notification-toast');

    screen.getByRole('button', { name: 'Dismiss notification' }).focus();
    await user.keyboard(key);
    expect(onOpen).not.toHaveBeenCalled();
    await waitForToastCount(0);
  });

  it('opens the conversation from the keyboard when the row is focused and Enter is pressed', async () => {
    const user = userEvent.setup();
    const onOpen = mock(() => {});
    renderToaster();

    showNotificationToast(makeNotification(), ACTOR, onOpen);
    await screen.findByTestId('notification-toast');

    const row = screen.getByTestId('notification-toast-name').closest('button');
    if (!row) throw new Error('toast row is not a button');
    row.focus();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledTimes(1);
    await waitForToastCount(0);
  });
});
