import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles, type ContactsTab } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AdminSidebarSection } from '../AdminSidebarSection';
import { TopBar } from '../TopBar';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;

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

function ContactsStateDriver({ tab }: { tab: ContactsTab }) {
  const { setActiveModule, setContactsTab } = useAchilles();
  useEffect(() => {
    setActiveModule('contacts');
    setContactsTab(tab);
  }, [setActiveModule, setContactsTab, tab]);
  return null;
}

function mountTopBar(opts: { features: string[]; tab: ContactsTab; guest?: boolean }) {
  return render(
    <AccessProvider config={API_ONLY} capabilities={opts.features} migrated={opts.features}>
      <AchillesProvider dataSource={opts.guest ? asUser(GUEST.id) : seedWorkspaceDataSource}>
        <TooltipProvider>
          <ContactsStateDriver tab={opts.tab} />
          <TopBar />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('AdminSidebarSection and TopBar gating', () => {
  it('gates Users sidebar item on admin.users', () => {
    const view = render(
      <AccessProvider config={API_ONLY} capabilities={['admin', 'admin.teams']} migrated={['admin', 'admin.teams']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <AdminSidebarSection />
        </AchillesProvider>
      </AccessProvider>
    );
    expect(screen.getByRole('button', { name: /Teams & Spaces/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Users' })).toBeNull();
    view.unmount();

    render(
      <AccessProvider config={API_ONLY} capabilities={['admin', 'admin.users']} migrated={['admin', 'admin.users']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <AdminSidebarSection />
        </AchillesProvider>
      </AccessProvider>
    );
    expect(screen.getByRole('button', { name: 'Users' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Teams & Spaces/ })).toBeNull();
  });

  it('falls back hidden guest contacts tabs (teams, external, groups) to Collaborators in TopBar', () => {
    for (const tab of ['teams', 'external', 'groups'] as const) {
      const view = mountTopBar({ features: ['contacts', 'chat'], tab, guest: true });
      const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
      expect(within(crumb).getByText('Collaborators')).toBeTruthy();
      view.unmount();
    }
  });

  it('falls back groups without contacts.groups and agents without agents to Organization in TopBar', () => {
    const groupsHidden = mountTopBar({ features: ['contacts'], tab: 'groups' });
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Organization')).toBeTruthy();
    groupsHidden.unmount();

    const groupsVisible = mountTopBar({ features: ['contacts', 'contacts.groups'], tab: 'groups' });
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Groups')).toBeTruthy();
    groupsVisible.unmount();

    const agentsHidden = mountTopBar({ features: ['contacts'], tab: 'agents' });
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('Organization')).toBeTruthy();
    agentsHidden.unmount();

    mountTopBar({ features: ['contacts', 'agents'], tab: 'agents' });
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByText('AI Agents')).toBeTruthy();
  });
});
