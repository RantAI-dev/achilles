import { afterEach, describe, expect, it, mock } from 'bun:test';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { SessionContext, type Session } from '../../../auth/SessionContext';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };
const API_HYBRID: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: true };
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;
const OTHER_PERSONA = usersFixture[1].name;

function withUserPatch(patch: Partial<(typeof usersFixture)[number]>): WorkspaceDataSource {
  return {
    id: 'test-user-patch',
    mode: 'api',
    loadInitialSnapshot: () => {
      const snap = seedWorkspaceDataSource.loadInitialSnapshot();
      return {
        ...snap,
        users: snap.users.map((u) => (u.id === snap.defaultUserId ? { ...u, ...patch } : u)),
      };
    },
  };
}

function asUser(userId: string): WorkspaceDataSource {
  return {
    id: `test-as-${userId}`,
    mode: 'api',
    loadInitialSnapshot: () => ({
      ...seedWorkspaceDataSource.loadInitialSnapshot(),
      defaultUserId: userId,
    }),
  };
}

function mountShell(opts: {
  path?: string;
  config: Pick<ApiConfig, 'mode' | 'hybrid'>;
  features?: string[];
  dataSource?: WorkspaceDataSource;
  session?: Session;
  children?: React.ReactNode;
}) {
  window.history.replaceState(null, '', opts.path ?? '/');
  const inner = (
    <AchillesProvider dataSource={opts.dataSource ?? seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
        {opts.children}
      </TooltipProvider>
    </AchillesProvider>
  );
  const gated = (
    <AccessProvider
      config={opts.config}
      capabilities={opts.features ?? []}
      migrated={opts.features ?? []}
    >
      {inner}
    </AccessProvider>
  );
  return render(
    opts.session ? (
      <SessionContext.Provider value={opts.session}>{gated}</SessionContext.Provider>
    ) : (
      gated
    )
  );
}

async function expectExpandedCopilotFocused() {
  expect(await screen.findByLabelText(/^(Close|Collapse) Copilot$/)).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.getAttribute('placeholder') ?? '').toMatch(/Ask Copilot/));
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('ProfileMenu gating', () => {
  it('in hybrid mode shows Reset Demo Data and Sign out, but no persona list', async () => {
    const signOut = mock(async () => {});
    mountShell({
      config: API_HYBRID,
      session: { me: null, signOut },
    });

    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect(screen.getByText('Reset Demo Data')).toBeTruthy();
    expect(screen.getByText('Sign out')).toBeTruthy();
    expect(screen.queryByText(OTHER_PERSONA)).toBeNull();

    await userEvent.click(screen.getByText('Sign out'));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('hides presence dot and presence selector when presence is hidden, and shows them when enabled', async () => {
    const view = mountShell({ config: API_ONLY, features: ['tasks'] });
    const trigger = screen.getByLabelText(/persona switcher|profile/i);
    expect(within(trigger).queryByTitle('Available')).toBeNull();

    await userEvent.click(trigger);
    expect(screen.queryByText('Set Presence')).toBeNull();
    view.unmount();

    mountShell({ config: API_ONLY, features: ['tasks', 'presence'] });
    const trigger2 = screen.getByLabelText(/persona switcher|profile/i);
    expect(within(trigger2).getByTitle('Available')).toBeTruthy();

    await userEvent.click(trigger2);
    expect(screen.getByText('Set Presence')).toBeTruthy();
  });

  it('labels the guest persona Guest, the same name the Users table uses', async () => {
    // The Preview-as-Role list only exists in demo mode, where persona switching is allowed.
    mountShell({ config: { mode: 'demo', hybrid: false }, features: ['tasks'] });
    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect(screen.queryByText('External Guest')).toBeNull();
    const guestRow = screen.getByText(GUEST.name).closest('button');
    expect(within(guestRow!).getByText(/· Guest/)).toBeTruthy();
  });

  it('labels the owner with the same role name the Users table uses, not Org Admin', async () => {
    // The seeded caller is the organization owner. The popover badge and the persona list read the same label.
    mountShell({ config: API_ONLY, features: ['tasks'] });
    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect(screen.queryByText('Org Admin')).toBeNull();
    expect(screen.queryByText('Org Owner')).toBeNull();
    expect(screen.getAllByText('Owner').length).toBeGreaterThan(0);
  });

  it('shows email in profile subtitle when role and departmentName are both empty', async () => {
    const dataSource = withUserPatch({
      role: '',
      departmentName: '',
      email: 'alice.only@example.com',
    });
    mountShell({ config: API_ONLY, features: ['tasks'], dataSource });

    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect(screen.getByText('alice.only@example.com')).toBeTruthy();
  });
});

describe('QuickCreateMenu gating', () => {
  it('places separators only between non-empty groups and respects guest limits', async () => {
    const view = mountShell({ config: API_ONLY, features: ['tasks', 'mail'] });
    await userEvent.click(screen.getByLabelText('Quick create'));
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent?.trim())).toEqual([
      'New Issue',
      'Compose Email',
    ]);
    expect(within(menu).getAllByRole('separator')).toHaveLength(1);
    view.unmount();

    const view2 = mountShell({ config: API_ONLY, features: ['workspace'] });
    await userEvent.click(screen.getByLabelText('Quick create'));
    const menu2 = screen.getByRole('menu');
    expect(within(menu2).getAllByRole('menuitem')).toHaveLength(5);
    expect(within(menu2).queryAllByRole('separator')).toHaveLength(0);
    view2.unmount();

    mountShell({
      config: API_ONLY,
      features: ['tasks', 'meetings', 'approvals', 'chat', 'agents'],
      dataSource: asUser(GUEST.id),
    });
    await userEvent.click(screen.getByLabelText('Quick create'));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent?.trim())).toEqual([
      'New Issue',
      'New Direct Message',
    ]);
  });
});

describe('TopBar, AdminModule and docs fallback gating', () => {
  it('shows organization name in breadcrumb when no module is visible and Home click does nothing', async () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    mountShell({ path: '/chat', config: API_ONLY, features: [] });
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(breadcrumb).getByText(snap.organization.name)).toBeTruthy();

    await userEvent.click(screen.getByLabelText('Achilles Home'));
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
  });

  it('redirects /docs/architecture to first visible module when docs is hidden', async () => {
    mountShell({ path: '/docs/architecture', config: API_ONLY, features: ['tasks'] });
    expect(screen.queryByText('Nothing is available here yet.')).toBeNull();
    expect(screen.queryByText('Requirements & Architecture')).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeTruthy();
  });

  it('home button navigates to first visible module when home is hidden', async () => {
    mountShell({ path: '/contacts', config: API_ONLY, features: ['tasks', 'contacts'] });
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(breadcrumb).getByText('Contacts')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('Achilles Home'));
    expect(within(breadcrumb).getByText('Tasks')).toBeTruthy();
  });

  it('opens Admin on ai_gov before teams and keeps AI Governance link visible on Teams', async () => {
    mountShell({
      path: '/admin',
      config: API_ONLY,
      features: ['admin', 'admin.teams', 'admin.ai_gov'],
    });
    expect(await screen.findByRole('heading', { name: /AI Governance/ })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /Teams & Spaces/ }));
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' })).toBeTruthy();
    expect(within(screen.getByRole('main')).getByRole('button', { name: /AI Governance/ })).toBeTruthy();
  });

  it('keeps an admin on AI Governance when an agent name is clicked and agents is hidden', async () => {
    mountShell({ path: '/admin', config: API_ONLY, features: ['tasks', 'admin', 'admin.ai_gov'] });
    expect(await screen.findByRole('heading', { name: /AI Governance/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Policy & Onboarding Helper' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('heading', { name: 'Tasks' })).toBeNull();
    expect(screen.getByRole('heading', { name: /AI Governance/ })).toBeTruthy();
  });

  it('opens the Copilot drawer from the top bar when copilot is the only feature', async () => {
    mountShell({ path: '/', config: API_ONLY, features: ['copilot'] });
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Copilot/ }));
    await expectExpandedCopilotFocused();
  });

  it('opens the Copilot drawer with Ctrl+J when copilot is the only feature', async () => {
    mountShell({ path: '/', config: API_ONLY, features: ['copilot'] });
    await userEvent.keyboard('{Control>}j{/Control}');
    await expectExpandedCopilotFocused();
  });

  it('never truncates the final breadcrumb segment while earlier ones truncate', async () => {
    mountShell({
      path: '/admin',
      config: API_ONLY,
      features: ['admin', 'admin.teams', 'admin.ai_gov'],
    });
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    const leaf = within(breadcrumb).getByText('AI Governance');
    expect(leaf.className).toContain('shrink-0');
    expect(leaf.className).not.toContain('truncate');
    const earlier = within(breadcrumb).getByRole('button', { name: 'Admin' });
    expect(earlier.className).toContain('truncate');
  });

  it('gives the breadcrumb the free width on a phone instead of an equal share with the right cluster', async () => {
    mountShell({ path: '/admin', config: API_ONLY, features: ['admin'] });
    const header = screen.getByRole('navigation', { name: 'Breadcrumb' }).closest('header');
    // Below sm the right column takes only its content, so the left one gets the rest of the row.
    expect(header?.className).toContain('max-sm:grid-cols-[minmax(0,1fr)_auto_auto]');
  });

  it('shows Admin without tab crumb when no admin tab is accessible', async () => {
    mountShell({
      path: '/admin',
      config: API_ONLY,
      features: ['admin'],
    });
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(breadcrumb).getByText('Admin')).toBeTruthy();
    expect(within(breadcrumb).queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(await screen.findByText('No admin sections are enabled on the server.')).toBeTruthy();
  });

  it('gates the TopBar watermark pill on dlp', async () => {
    const WatermarkEnabler = () => {
      const { setWatermarkEnabled } = useAchilles();
      useEffect(() => {
        setWatermarkEnabled(true);
      }, [setWatermarkEnabled]);
      return null;
    };

    const view = mountShell({
      path: '/tasks',
      config: API_ONLY,
      features: ['tasks'],
      children: <WatermarkEnabler />,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('Watermark Active')).toBeNull();
    view.unmount();

    mountShell({
      path: '/tasks',
      config: API_ONLY,
      features: ['tasks', 'dlp'],
      children: <WatermarkEnabler />,
    });
    expect(await screen.findByText('Watermark Active')).toBeTruthy();
  });
});
