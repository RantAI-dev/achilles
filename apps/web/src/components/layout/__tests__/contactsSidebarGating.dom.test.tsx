import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import type { ContactsTab } from '../../../store/types';
import { TooltipProvider } from '../../ui/tooltip';
import { ContextSidebar } from '../ContextSidebar';

const ALL_FEATURES = ['contacts', 'contacts.departments', 'contacts.groups', 'chat', 'agents'];

function makeDataSource(role: 'owner' | 'guest'): WorkspaceDataSource {
  return {
    id: `sidebar-contacts-${role}`,
    mode: 'api',
    loadInitialSnapshot: () => {
      const snap = seedWorkspaceDataSource.loadInitialSnapshot();
      const user = snap.users.find((u) => u.orgRole === role) ?? snap.users[0];
      return {
        ...snap,
        defaultUserId: user.id,
      };
    },
  };
}

function SidebarStateInit({ tab }: { tab: ContactsTab }) {
  const { setActiveModule, setContactsTab } = useAchilles();
  useEffect(() => {
    setActiveModule('contacts');
    setContactsTab(tab);
  }, [tab, setActiveModule, setContactsTab]);
  return null;
}

function mountSidebar(opts: {
  capabilities: string[];
  role?: 'owner' | 'guest';
  tab?: ContactsTab;
}) {
  const { runtime } = scriptedRuntime({});
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={{ mode: 'api', hybrid: false }}
          capabilities={opts.capabilities}
          migrated={ALL_FEATURES}
        >
          <AchillesProvider dataSource={makeDataSource(opts.role ?? 'owner')}>
            <TooltipProvider>
              <SidebarStateInit tab={opts.tab ?? 'org'} />
              <ContextSidebar />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(async () => {
  await tick(10);
});

describe('ContextSidebar contacts section gating', () => {
  it('hides User Groups, AI Agents and Departments when those capabilities are absent, and highlights Org Chart on hidden tab fallback', () => {
    mountSidebar({
      capabilities: ['contacts'],
      tab: 'groups',
    });

    const orgButton = screen.getByRole('button', { name: 'Org Chart' });
    expect(orgButton.className).toContain('bg-brand-soft');
    expect(screen.getByRole('button', { name: 'Teams' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'External Contacts' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'User Groups' })).toBeNull();
    expect(screen.queryByRole('button', { name: /AI Agents/ })).toBeNull();
    expect(screen.queryByText('Departments')).toBeNull();
  });

  it('shows User Groups, AI Agents and Departments when enabled', () => {
    mountSidebar({
      capabilities: ALL_FEATURES,
      tab: 'org',
    });

    expect(screen.getByRole('button', { name: 'User Groups' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /AI Agents/ })).toBeTruthy();
    expect(screen.getByText('Departments')).toBeTruthy();
  });

  it('hides Teams, User Groups, External Contacts and Departments for guests and highlights Collaborators on fallback', () => {
    mountSidebar({
      capabilities: ALL_FEATURES,
      role: 'guest',
      tab: 'external',
    });

    const collabButton = screen.getByRole('button', { name: 'Collaborators' });
    expect(collabButton.className).toContain('bg-brand-soft');
    expect(screen.getByRole('button', { name: /AI Agents/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Teams' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'User Groups' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'External Contacts' })).toBeNull();
    expect(screen.queryByText('Departments')).toBeNull();
  });
  // These fallbacks were asserted on the TopBar breadcrumb before the shell revamp removed it; the
  // selected module-menu row is now where the effective tab shows.
  it('falls back hidden guest tabs (teams, external, groups) to Collaborators', () => {
    for (const tab of ['teams', 'external', 'groups'] as const) {
      const view = mountSidebar({ capabilities: ['contacts', 'chat'], role: 'guest', tab });
      expect(screen.getByRole('button', { name: 'Collaborators' }).className).toContain('bg-brand-soft');
      view.unmount();
    }
  });

  it('falls back groups without contacts.groups and agents without agents to Org Chart', () => {
    const groupsHidden = mountSidebar({ capabilities: ['contacts'], tab: 'groups' });
    expect(screen.getByRole('button', { name: 'Org Chart' }).className).toContain('bg-brand-soft');
    groupsHidden.unmount();

    const groupsVisible = mountSidebar({ capabilities: ['contacts', 'contacts.groups'], tab: 'groups' });
    expect(screen.getByRole('button', { name: 'User Groups' }).className).toContain('bg-brand-soft');
    groupsVisible.unmount();

    const agentsHidden = mountSidebar({ capabilities: ['contacts'], tab: 'agents' });
    expect(screen.getByRole('button', { name: 'Org Chart' }).className).toContain('bg-brand-soft');
    agentsHidden.unmount();

    mountSidebar({ capabilities: ['contacts', 'agents'], tab: 'agents' });
    expect(screen.getByRole('button', { name: /AI Agents/ }).className).toContain('bg-brand-soft');
  });
});
