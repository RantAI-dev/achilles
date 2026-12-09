import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { HomeModule } from '../HomeModule';

function mountHome() {
  const { runtime } = scriptedRuntime(
    {
      'GET /v1/notifications?limit=30&unreadOnly=false': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/notifications/unread-count': () => Response.json({ unreadCount: 0 }),
      'GET /v1/notification-settings': () =>
        Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false }),
    },
    { migrated: ['notifications', 'home'] }
  );
  runtime.setCapabilities(['notifications', 'home']);
  return render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={['notifications', 'home']} migrated={['notifications', 'home']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  );
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  resetAllStores();
  await tick(10);
});

describe('Home overview', () => {
  it('greets the user, keeps the Copilot composer and shows the summary line', async () => {
    mountHome();
    expect(await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), / })).toBeTruthy();
    expect(screen.getByPlaceholderText(/Ask Copilot anything/)).toBeTruthy();
    expect(screen.getByText((_, el) => el?.tagName === 'P' && /approvals? waiting/.test(el.textContent ?? ""))).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Inbox' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Recent files' })).toBeTruthy();
  });

  it('approves a pending request from the inbox', async () => {
    const user = userEvent.setup();
    mountHome();
    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    const before = within(inbox).getAllByRole('button', { name: /Approve/ }).length;
    expect(before).toBeGreaterThan(0);
    await user.click(within(inbox).getAllByRole('button', { name: /Approve/ })[0]);
    await waitFor(() => {
      expect(within(inbox).queryAllByRole('button', { name: /Approve/ }).length).toBe(before - 1);
    });
  });

  it('filters the inbox with the tabs', async () => {
    const user = userEvent.setup();
    mountHome();
    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(within(inbox).getAllByRole('button', { name: /Approve/ }).length).toBeGreaterThan(0);
    await user.click(within(inbox).getByRole('button', { name: 'Mentions' }));
    expect(within(inbox).queryAllByRole('button', { name: /Approve/ }).length).toBe(0);
    await user.click(within(inbox).getByRole('button', { name: 'Approvals' }));
    expect(within(inbox).getAllByRole('button', { name: /Approve/ }).length).toBeGreaterThan(0);
  });
});
