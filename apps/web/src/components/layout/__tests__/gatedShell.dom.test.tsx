// W1-8: the shell shows only what the transport layer says is reachable (docs/cutover.md).
import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };
const DEMO: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'demo', hybrid: false };
const MODULE_LABELS = ['Home', 'Agents', 'Chat', 'Mail', 'Calendar', 'Meetings', 'Workspace', 'Tasks', 'Approvals', 'Contacts', 'Admin'];
const MEMBER = usersFixture.find((u) => u.orgRole === 'member')!;
const OTHER_PERSONA = usersFixture[1].name;

function asUser(userId: string): WorkspaceDataSource {
  return {
    id: `seed-as-${userId}`,
    mode: 'api',
    loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: userId }),
  };
}

function mount(opts: {
  path: string;
  config?: Pick<ApiConfig, 'mode' | 'hybrid'>;
  features?: string[];
  dataSource?: WorkspaceDataSource;
}) {
  window.history.replaceState(null, '', opts.path);
  const shell = (
    <AchillesProvider dataSource={opts.dataSource ?? seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  return render(
    opts.config ? (
      <AccessProvider config={opts.config} capabilities={opts.features ?? []} migrated={opts.features ?? []}>
        {shell}
      </AccessProvider>
    ) : (
      shell
    )
  );
}

function railModules(): string[] {
  const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
  return MODULE_LABELS.filter((label) =>
    within(nav)
      .queryAllByRole('button')
      // A rail item with unread messages is named "Chat, 12 unread".
      .some((b) => (b.getAttribute('aria-label') ?? '').replace(/, [\d,]+ unread$/, '') === label)
  );
}

async function openProfileMenu() {
  await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
}

// Creation lives in each page header and in the ⌘K palette's Quick Actions (the rail has no "+").
async function openQuickActions(): Promise<string[]> {
  await userEvent.click(screen.getByRole('button', { name: /^Search or jump to/ }));
  const heading = await screen.findByText('Quick Actions');
  const group = heading.closest('[cmdk-group]') as HTMLElement;
  return within(group).queryAllByRole('option').map((o) => (o.querySelector('p')?.textContent ?? '').trim());
}

afterEach(async () => {
  // Let menus and transitions settle before the DOM is detached.
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('gated shell, api mode with nothing backed', () => {
  it('at /chat shows the empty state and no module, search, copilot, sidebar, mode switcher or quick create', async () => {
    mount({ path: '/chat', config: API_ONLY });
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
    expect(railModules()).toEqual([]);
    // The Chat context sidebar.
    expect(screen.queryByRole('heading', { name: 'Messenger' })).toBeNull();
    expect(screen.queryByLabelText('New Conversation')).toBeNull();
    expect(screen.queryByLabelText('Hide module menu')).toBeNull();
    expect(screen.queryByLabelText('Show module menu')).toBeNull();
    expect(screen.queryByText('Live Prototype')).toBeNull();
    expect(screen.queryByText('Requirements & Architecture')).toBeNull();
    expect(screen.queryByLabelText('Search workspace')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Search/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copilot/ })).toBeNull();
    expect(screen.queryByLabelText('Project scope')).toBeNull();
  });

  it('at /docs/architecture shows the empty state, not the docs viewer', () => {
    mount({ path: '/docs/architecture', config: API_ONLY });
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
    expect(screen.queryByText('Requirements & Architecture')).toBeNull();
    expect(screen.queryByText('Live Prototype')).toBeNull();
  });

  it('offers Sign out, and no persona list or Reset Demo Data, in the profile menu', async () => {
    mount({ path: '/', config: API_ONLY });
    await openProfileMenu();
    expect(screen.getByText('Sign out')).toBeTruthy();
    expect(screen.queryByText('Reset Demo Data')).toBeNull();
    expect(screen.queryByText(OTHER_PERSONA)).toBeNull();
  });
});

describe('gated shell, api mode with tasks and the Admin Teams tab backed', () => {
  const FEATURES = ['tasks', 'admin', 'admin.teams'];

  it('shows an owner only Tasks and Admin, and Admin opens on Teams with no other tab', async () => {
    mount({ path: '/admin', config: API_ONLY, features: FEATURES });
    expect(railModules()).toEqual(['Tasks', 'Admin']);
    // AdminModule is lazy; a loaded full suite can take over a second to resolve it.
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' }, { timeout: 4000 })).toBeTruthy();
    for (const hidden of ['Security & DLP', 'SSO & Directory Sync', 'AI Governance', 'Audit Logs']) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
    expect(screen.queryByRole('heading', { name: /Data Loss Prevention/ })).toBeNull();
  });

  it('offers only the Tasks item in the palette Quick Actions', async () => {
    mount({ path: '/tasks', config: API_ONLY, features: [...FEATURES, 'search'] });
    expect(await openQuickActions()).toEqual(['New Issue']);
  });

  it('shows a member who is not an org admin only Tasks', () => {
    mount({ path: '/admin', config: API_ONLY, features: FEATURES, dataSource: asUser(MEMBER.id) });
    expect(railModules()).toEqual(['Tasks']);
    expect(screen.queryByText('Nothing is available here yet.')).toBeNull();
  });
});

describe('gated shell, demo door', () => {
  it('shows every module, search and copilot, and the docs viewer in the profile menu, with or without a provider', async () => {
    for (const config of [undefined, DEMO]) {
      const view = mount({ path: '/', config });
      expect(railModules()).toEqual(MODULE_LABELS);
      expect(screen.getByRole('button', { name: /^Search or jump to/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Copilot/ })).toBeTruthy();
      expect(screen.queryByText('Nothing is available here yet.')).toBeNull();
      await openProfileMenu();
      expect(screen.getByRole('button', { name: 'Requirements & Architecture' })).toBeTruthy();
      view.unmount();
    }
  });

  it('offers the persona list and Reset Demo Data, and no Sign out', async () => {
    mount({ path: '/', config: DEMO });
    await openProfileMenu();
    expect(screen.getByText('Reset Demo Data')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Switch persona/ }));
    expect(screen.getByText(OTHER_PERSONA)).toBeTruthy();
    expect(screen.queryByText('Sign out')).toBeNull();
  });
});
