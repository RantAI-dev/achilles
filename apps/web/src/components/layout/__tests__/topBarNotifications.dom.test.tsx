import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import type { NotificationResponse } from '../../../api/clients/notifications';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { HomeModule } from '../../../modules/home/HomeModule';
import { chatNav } from '../../../modules/chat/state/chatNav';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { TooltipProvider } from '../../ui/tooltip';
import { TopBar } from '../TopBar';

function makeNotification(overrides: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    id: 'n-1',
    recipientId: usersFixture[0].id,
    kind: 'chat_dm',
    source: 'chat',
    actorId: usersFixture[1].id,
    target: { type: 'conversation', id: 'conv-42', parentId: null },
    preview: 'Meet at 2pm?',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2026-12-04T11:30:00.000Z',
    createdAt: '2026-12-04T11:30:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('TopBar NotificationCenter & Home DND wiring', () => {
  it('mounts bell in TopBar, marks clicked item read and opens target, skips restricted items, and sends newest occurredAt on Mark all read', async () => {
    const newer = makeNotification({
      id: 'n-newer',
      occurredAt: '2026-12-04T11:45:00.000Z',
      preview: 'New DM',
    });
    const restricted = makeNotification({
      id: 'n-restricted',
      actorId: null,
      target: null,
      preview: null,
      isRestricted: true,
      occurredAt: '2026-12-04T11:20:00.000Z',
    });

    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=30&unreadOnly=false': () =>
          Response.json({ data: [newer, restricted], nextCursor: null }),
        'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 2 }),
        'GET /v1/notification-settings': () =>
          Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false }),
        'POST /v1/notifications/n-newer/read': () => new Response(null, { status: 204 }),
        'POST /v1/notifications/read-all': () => Response.json({ unreadCount: 0 }),
      },
      { migrated: ['notifications', 'home', 'chat'] }
    );
    runtime.setCapabilities(['notifications', 'home', 'chat']);

    function ModuleProbe() {
      const { activeModule } = useAchilles();
      return <span data-testid="active-module">{activeModule}</span>;
    }

    const user = userEvent.setup();
    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['notifications', 'home', 'chat']}
          migrated={['notifications', 'home', 'chat']}
        >
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <TopBar />
              <ModuleProbe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    );

    const bell = await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    await user.click(bell);

    expect(await screen.findByText('You no longer have access to this item')).toBeTruthy();
    await user.click(screen.getByText('You no longer have access to this item'));
    expect(screen.getByTestId('active-module').textContent).toBe('home');
    expect(calls.some((c) => c.key === 'POST /v1/notifications/n-restricted/read')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => {
      const readAll = calls.find((c) => c.key === 'POST /v1/notifications/read-all');
      expect(readAll?.body).toEqual({ upToOccurredAt: newer.occurredAt });
    });

    // Clicking a normal item marks it read and opens its target conversation in Chat.
    await user.click(screen.getByText('New DM'));
    await waitFor(() => {
      expect(screen.getByTestId('active-module').textContent).toBe('chat');
      expect(chatNav.getSnapshot().activeConversationId).toBe('conv-42');
    });
  });

  it('hides the TopBar bell when notifications capability is disabled', () => {
    const { runtime } = scriptedRuntime({}, { migrated: ['home'] });
    runtime.setCapabilities(['home']);

    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['home']} migrated={['home']}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <TopBar />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    );

    expectAbsent(screen.queryByRole('button', { name: /^Notifications/ }));
  });

  it('reads and writes /v1/notification-settings from the Home DND button', async () => {
    let dndEnabled = false;
    const { runtime, calls } = scriptedRuntime(
      {
        'GET /v1/notifications?limit=30&unreadOnly=false': () =>
          Response.json({ data: [], nextCursor: null }),
        'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 0 }),
        'GET /v1/notification-settings': () =>
          Response.json({ isDndEnabled: dndEnabled, dndEndsAt: null, isDndActive: dndEnabled }),
        'PUT /v1/notification-settings': (body) => {
          const next = body as { isDndEnabled: boolean; dndEndsAt: string | null };
          dndEnabled = next.isDndEnabled;
          return Response.json({
            isDndEnabled: dndEnabled,
            dndEndsAt: next.dndEndsAt,
            isDndActive: dndEnabled,
          });
        },
      },
      { migrated: ['notifications', 'home'] }
    );
    runtime.setCapabilities(['notifications', 'home']);

    const user = userEvent.setup();
    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['notifications', 'home']}
          migrated={['notifications', 'home']}
        >
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <HomeModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    );

    const dndBtn = await screen.findByRole('button', { name: 'Enable Do Not Disturb' });
    await user.click(dndBtn);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Disable Do Not Disturb' })).toBeTruthy();
    });
    expect(calls.find((c) => c.key === 'PUT /v1/notification-settings')?.body).toEqual({
      isDndEnabled: true,
      dndEndsAt: null,
    });
  });
});
