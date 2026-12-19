import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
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
import { directoryRoutes } from '../../../modules/contacts/__tests__/directoryHarness';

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
  const { runtime } = scriptedRuntime(directoryRoutes());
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

const item = (name: RegExp) => screen.getByRole('button', { name });
const active = (name: RegExp) => item(name).getAttribute('aria-current') === 'page';

describe('ContextSidebar contacts section gating', () => {
  it('hides Groups, AI agents and Departments when those capabilities are absent, and marks Everyone on a hidden tab', () => {
    mountSidebar({ capabilities: ['contacts'], tab: 'groups' });
    expect(active(/^Everyone/)).toBe(true);
    expect(screen.getByText('Teams')).toBeTruthy();
    expect(item(/^External/)).toBeTruthy();
    expectAbsent(screen.queryByText('Groups'));
    expectAbsent(screen.queryByRole('button', { name: /^AI agents/ }));
    expectAbsent(screen.queryByText('Departments'));
  });

  // Departments and groups come from the API, so their sections are covered behind the session gate in
  // modules/contacts/__tests__/ContactsModule.dom.test.tsx.
  it('shows AI agents when enabled', () => {
    mountSidebar({ capabilities: ALL_FEATURES, tab: 'org' });
    expect(item(/^AI agents/)).toBeTruthy();
  });

  it('hides Teams, Groups, External and Departments for guests and marks Collaborators on fallback', () => {
    mountSidebar({ capabilities: ALL_FEATURES, role: 'guest', tab: 'external' });
    expect(active(/^Collaborators/)).toBe(true);
    expect(item(/^AI agents/)).toBeTruthy();
    expectAbsent(screen.queryByText('Teams'));
    expectAbsent(screen.queryByText('Groups'));
    expectAbsent(screen.queryByRole('button', { name: /^External/ }));
    expectAbsent(screen.queryByText('Departments'));
  });

  // The selected module-menu row is where the effective tab shows.
  it('falls back hidden guest tabs (teams, external, groups) to Collaborators', () => {
    for (const tab of ['teams', 'external', 'groups'] as const) {
      const view = mountSidebar({ capabilities: ['contacts', 'chat'], role: 'guest', tab });
      expect(active(/^Collaborators/)).toBe(true);
      view.unmount();
    }
  });

  it('falls back groups without contacts.groups and agents without agents to Everyone', () => {
    const groupsHidden = mountSidebar({ capabilities: ['contacts'], tab: 'groups' });
    expect(active(/^Everyone/)).toBe(true);
    groupsHidden.unmount();

    const groupsVisible = mountSidebar({ capabilities: ['contacts', 'contacts.groups'], tab: 'groups' });
    expect(active(/^Everyone/)).toBe(false);
    groupsVisible.unmount();

    const agentsHidden = mountSidebar({ capabilities: ['contacts'], tab: 'agents' });
    expect(active(/^Everyone/)).toBe(true);
    agentsHidden.unmount();

    mountSidebar({ capabilities: ['contacts', 'agents'], tab: 'agents' });
    expect(active(/^AI agents/)).toBe(true);
  });
});
