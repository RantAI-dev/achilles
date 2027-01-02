import { afterEach, describe, expect, it, mock } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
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
  // The docked panel has no close button: its divider closes it, and the top-bar toggle shows it is open.
  expect(await screen.findByRole('separator', { name: 'Resize Copilot' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Copilot/ }).getAttribute('aria-pressed')).toBe('true');
  await waitFor(() => expect(document.activeElement?.getAttribute('placeholder') ?? '').toMatch(/Ask Copilot/));
}

// Creation lives in each page header and in the ⌘K palette's Quick Actions (the rail has no "+").
async function quickActionLabels(): Promise<string[]> {
  await userEvent.click(screen.getByRole('button', { name: /^Search or jump to/ }));
  const group = (await screen.findByText('Quick Actions')).closest('[cmdk-group]') as HTMLElement;
  return within(group).queryAllByRole('option').map((o) => (o.querySelector('p')?.textContent ?? '').trim());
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
    expect(await screen.findByText('Reset Demo Data')).toBeTruthy();
    expect(await screen.findByText('Sign out')).toBeTruthy();
    expectAbsent(screen.queryByText(OTHER_PERSONA));

    await userEvent.click(screen.getByText('Sign out'));
    expect(signOut).toHaveBeenCalledTimes(1);
  }, 15000); // A cold first mount of the whole shell plus two popovers can pass bun's 5 s under load.

  it('hides presence dot and presence selector when presence is hidden, and shows them when enabled', async () => {
    const view = mountShell({ config: API_ONLY, features: ['tasks'] });
    const trigger = screen.getByLabelText(/persona switcher|profile/i);
    expectAbsent(within(trigger).queryByTitle('Available'));

    await userEvent.click(trigger);
    expectAbsent(screen.queryByText('Presence'));
    view.unmount();

    mountShell({ config: API_ONLY, features: ['tasks', 'presence'] });
    const trigger2 = screen.getByLabelText(/persona switcher|profile/i);
    expect(within(trigger2).getByTitle('Available')).toBeTruthy();

    await userEvent.click(trigger2);
    expect(await screen.findByText('Presence')).toBeTruthy();
  }, 15000); // Mounts the shell twice; see the hybrid test above for the load budget.

  it('labels the guest persona Guest, the same name the Users table uses', async () => {
    // The Preview-as-Role list only exists in demo mode, where persona switching is allowed.
    mountShell({ config: { mode: 'demo', hybrid: false }, features: ['tasks'] });
    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    await userEvent.click(await screen.findByRole('button', { name: /Switch persona/ }));
    const guestRow = (await screen.findByText(GUEST.name)).closest('button');
    // After the findBy, so the list has rendered and the absence means something.
    expectAbsent(screen.queryByText('External Guest'));
    expect(within(guestRow!).getByText(/· Guest/)).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('labels the owner with the same role name the Users table uses, not Org Admin', async () => {
    // The seeded caller is the organization owner. The popover badge and the persona list read the same label.
    mountShell({ config: API_ONLY, features: ['tasks'] });
    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect((await screen.findAllByText('Owner')).length).toBeGreaterThan(0);
    // After the findBy, so the popover has rendered and the absence means something.
    expectAbsent(screen.queryByText('Org Admin'));
    expectAbsent(screen.queryByText('Org Owner'));
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('shows email in profile subtitle when role and departmentName are both empty', async () => {
    const dataSource = withUserPatch({
      role: '',
      departmentName: '',
      email: 'alice.only@example.com',
    });
    mountShell({ config: API_ONLY, features: ['tasks'], dataSource });

    await userEvent.click(screen.getByLabelText(/persona switcher|profile/i));
    expect(await screen.findByText('alice.only@example.com')).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.
});

describe('Palette quick actions gating', () => {
  it('lists only reachable creates and respects guest limits', async () => {
    const view = mountShell({ config: API_ONLY, features: ['search', 'tasks', 'mail'] });
    expect(await quickActionLabels()).toEqual(['New Issue', 'Compose Email']);
    view.unmount();

    // The Drive with only a closed kind's editor offers no new file at all.
    const drive = mountShell({ config: API_ONLY, features: ['search', 'workspace', 'workspace.sheet'] });
    await userEvent.click(screen.getByRole('button', { name: /^Search or jump to/ }));
    expect(await screen.findByPlaceholderText(/Search Agents, Docs/)).toBeTruthy();
    expect(screen.queryAllByText('Quick Actions')).toHaveLength(0);
    expect(screen.queryAllByText('New Spreadsheet')).toHaveLength(0);
    drive.unmount();

    const kinds = ['workspace.doc', 'workspace.sheet', 'workspace.slide', 'workspace.form', 'workspace.base'];
    const view2 = mountShell({ config: API_ONLY, features: ['search', 'workspace', ...kinds] });
    expect(await quickActionLabels()).toEqual(['New Form', 'New Base']);
    view2.unmount();

    mountShell({
      config: API_ONLY,
      features: ['search', 'tasks', 'meetings', 'approvals', 'chat', 'agents'],
      dataSource: asUser(GUEST.id),
    });
    expect(await quickActionLabels()).toEqual(['New Issue', 'New Direct Message']);
  }, 20000); // Four shell mounts and four palette opens in one test; see the hybrid test above.
});

describe('TopBar, AdminModule and docs fallback gating', () => {
  it('keeps the empty state when no module is visible and Home click does nothing', async () => {
    mountShell({ path: '/chat', config: API_ONLY, features: [] });
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();

    await userEvent.click(screen.getByLabelText('Achilles Home'));
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('redirects /docs/architecture to first visible module when docs is hidden', async () => {
    mountShell({ path: '/docs/architecture', config: API_ONLY, features: ['tasks'] });
    expectAbsent(screen.queryByText('Nothing is available here yet.'));
    expectAbsent(screen.queryByText('Requirements & Architecture'));
    expect(await screen.findByRole('heading', { name: 'Work', level: 2 })).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  // The docs viewer has no module menu, so the rail shows the logo. With Home hidden, the logo
  // leaves the docs and opens the first visible module (Work), not the module the docs were opened from.
  it('the logo opens the first visible module when Home is hidden', async () => {
    function OpenDocsFromContacts() {
      const { setActiveModule, openDocsSection } = useAchilles();
      useEffect(() => {
        setActiveModule('contacts');
        openDocsSection('architecture');
      }, [setActiveModule, openDocsSection]);
      return null;
    }
    mountShell({ path: '/contacts', config: API_ONLY, features: ['tasks', 'contacts', 'docs'], children: <OpenDocsFromContacts /> });
    expect(await screen.findByLabelText('Achilles Home')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('Achilles Home'));
    // The rail lives in the shell, which re-renders while the lazy module loads, so wait for it.
    const rail = await screen.findByRole('navigation', { name: 'Primary navigation' }, { timeout: 8000 });
    await waitFor(
      () => expect(within(rail).getByRole('button', { name: 'Work' }).getAttribute('aria-current')).toBe('page'),
      { timeout: 8000 }
    );
  }, 30000); // Lazy-loads the Work module and the docs viewer; both can take 15 s or more at load 30 to 40.

  it('turns the mark into the module-menu toggle inside a module', async () => {
    mountShell({ path: '/contacts', config: API_ONLY, features: ['tasks', 'contacts'] });
    const rail = await screen.findByRole('navigation', { name: 'Primary navigation' });
    expect(within(rail).getByRole('button', { name: 'Contacts' }).getAttribute('aria-current')).toBe('page');
    expectAbsent(screen.queryByLabelText('Achilles Home'));
    await userEvent.click(screen.getByLabelText('Hide module menu'));
    expect(screen.getByLabelText('Show module menu').getAttribute('aria-pressed')).toBe('false');
    expect(within(rail).getByRole('button', { name: 'Contacts' }).getAttribute('aria-current')).toBe('page');
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('opens Admin on ai_gov before teams and keeps AI Governance link visible on Teams', async () => {
    mountShell({
      path: '/admin',
      config: API_ONLY,
      features: ['admin', 'admin.teams', 'admin.ai_gov'],
    });
    expect(await screen.findByRole('heading', { name: /AI Governance/ }, { timeout: 8000 })).toBeTruthy();

    await userEvent.click(await screen.findByRole('button', { name: /Teams & Spaces/ }));
    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' }, { timeout: 8000 })).toBeTruthy();
    expect(within(screen.getByRole('main')).getByRole('button', { name: /AI Governance/ })).toBeTruthy();
  }, 15000); // The Admin module lazy-renders each tab; one heading can take over 4 s on a loaded machine.

  it('keeps an admin on AI Governance when an agent name is clicked and agents is hidden', async () => {
    mountShell({ path: '/admin', config: API_ONLY, features: ['tasks', 'admin', 'admin.ai_gov'] });
    expect(await screen.findByRole('heading', { name: /AI Governance/ }, { timeout: 8000 })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Policy & Onboarding Helper' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectAbsent(screen.queryByRole('heading', { name: 'Work' }));
    expect(screen.getByRole('heading', { name: /AI Governance/ })).toBeTruthy();
  }, 15000); // Same Admin mount as the test above.

  it('opens the Copilot drawer from the top bar when copilot is the only feature', async () => {
    mountShell({ path: '/', config: API_ONLY, features: ['copilot'] });
    expect(screen.getByText('Nothing is available here yet.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Copilot/ }));
    await expectExpandedCopilotFocused();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('opens the Copilot drawer with Ctrl+J when copilot is the only feature', async () => {
    mountShell({ path: '/', config: API_ONLY, features: ['copilot'] });
    await userEvent.keyboard('{Control>}j{/Control}');
    await expectExpandedCopilotFocused();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

  it('shows the Admin empty notice when no admin tab is accessible', async () => {
    mountShell({
      path: '/admin',
      config: API_ONLY,
      features: ['admin'],
    });
    expect(await screen.findByText('No admin sections are enabled on the server.')).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.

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
    expectAbsent(screen.queryByText('Watermark Active'));
    view.unmount();

    mountShell({
      path: '/tasks',
      config: API_ONLY,
      features: ['tasks', 'dlp'],
      children: <WatermarkEnabler />,
    });
    expect(await screen.findByText('Watermark Active')).toBeTruthy();
  }, 15000); // Mounts the app shell; the 5 s default budget is too short under load.
});
