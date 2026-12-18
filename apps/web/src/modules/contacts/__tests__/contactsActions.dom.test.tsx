import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { CallsContext, idleCallsValue } from '../../calls/callsContext';
import { ContactsModule } from '../ContactsModule';
import { ContactsSidebarSection } from '../ContactsSidebarSection';
import { useContactsStore } from '../contactsStore';
import { ENGINEERING_DEPARTMENT_ID, directoryRoutes } from './directoryHarness';

const ALL = ['contacts', 'contacts.departments', 'contacts.groups', 'chat', 'mail', 'meetings', 'presence', 'calendar'];

function seeded(role?: 'owner' | 'guest'): WorkspaceDataSource {
  return {
    id: `contacts-actions-${role ?? 'owner'}`,
    mode: 'api',
    loadInitialSnapshot: () => {
      const snap = seedWorkspaceDataSource.loadInitialSnapshot();
      const user = (role && snap.users.find((u) => u.orgRole === role)) || snap.users[0];
      return { ...snap, defaultUserId: user.id };
    },
  };
}

function Setup({ departmentId }: { departmentId?: string }) {
  const { setActiveModule } = useAchilles();
  useEffect(() => {
    setActiveModule('contacts');
    useContactsStore.setState({ selectedDepartmentId: departmentId ?? null, chartOpen: false });
  }, [departmentId, setActiveModule]);
  return null;
}

/** Contacts behind an access config that backs every module in `ALL`, with `capabilities` on. */
function mount(opts: { capabilities: string[]; role?: 'owner' | 'guest'; calls?: boolean; departmentId?: string; sidebar?: boolean }) {
  const { runtime } = scriptedRuntime(
    {
      ...directoryRoutes(),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
    },
    { migrated: ALL }
  );
  runtime.setCapabilities(opts.capabilities);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={opts.capabilities} migrated={ALL}>
          <AchillesProvider dataSource={seeded(opts.role)}>
            <CallsContext.Provider value={{ ...idleCallsValue, available: !!opts.calls }}>
              <Setup departmentId={opts.departmentId} />
              {opts.sidebar && <ContactsSidebarSection />}
              <ContactsModule />
            </CallsContext.Provider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(async () => {
  await tick(10);
});

async function openProfile(name: RegExp) {
  await userEvent.click(await screen.findByRole('button', { name, pressed: false }, { timeout: 4000 }));
  return screen.findByRole('complementary', { name: /profile$/ });
}

const STATUS = /^(Available|In a Meeting|Busy|Out of Office)$/;

describe('what a profile offers follows the capabilities', () => {
  it('shows Message, Call, Email and Calendar when their capabilities are on', async () => {
    mount({ capabilities: ALL, calls: true });
    const panel = await openProfile(/Jordan Lee/);
    for (const name of ['Message', 'Call', 'Email', 'Calendar']) {
      expect(within(panel).getByRole('button', { name })).toBeTruthy();
    }
    expect(within(panel).getByRole('region', { name: 'Local time' })).toBeTruthy();
  }, 15000);

  // Each case turns exactly one capability off and keeps the rest on, so a missing gate shows up as a
  // control that should be gone. Absence is checked as `x === null` (see #420: a failing toBeNull() on
  // a DOM node can come back without throwing under bun).
  it('hides Call when calls are not available, and nothing else', async () => {
    mount({ capabilities: ALL, calls: false });
    const panel = await openProfile(/Jordan Lee/);
    expect(within(panel).queryByRole('button', { name: 'Call' }) === null).toBe(true);
    for (const name of ['Message', 'Email', 'Calendar']) {
      expect(within(panel).getByRole('button', { name })).toBeTruthy();
    }
    expect(within(panel).getByRole('region', { name: 'Local time' })).toBeTruthy();
  }, 15000);

  it('hides Email without the mail capability, and nothing else', async () => {
    mount({ capabilities: ALL.filter((c) => c !== 'mail'), calls: true });
    const panel = await openProfile(/Jordan Lee/);
    expect(within(panel).queryByRole('button', { name: 'Email' }) === null).toBe(true);
    for (const name of ['Message', 'Call', 'Calendar']) {
      expect(within(panel).getByRole('button', { name })).toBeTruthy();
    }
    expect(within(panel).getByRole('region', { name: 'Local time' })).toBeTruthy();
  }, 15000);

  it('hides Calendar and the working hours without the calendar capability, and nothing else', async () => {
    mount({ capabilities: ALL.filter((c) => c !== 'calendar'), calls: true });
    const panel = await openProfile(/Jordan Lee/);
    expect(within(panel).queryByRole('button', { name: 'Calendar' }) === null).toBe(true);
    expect(within(panel).queryByRole('region', { name: 'Local time' }) === null).toBe(true);
    for (const name of ['Message', 'Call', 'Email']) {
      expect(within(panel).getByRole('button', { name })).toBeTruthy();
    }
  }, 15000);

  it('hides Message without the chat capability, and nothing else', async () => {
    mount({ capabilities: ALL.filter((c) => c !== 'chat'), calls: true });
    const panel = await openProfile(/Jordan Lee/);
    expect(within(panel).queryByRole('button', { name: 'Message' }) === null).toBe(true);
    for (const name of ['Call', 'Email', 'Calendar']) {
      expect(within(panel).getByRole('button', { name })).toBeTruthy();
    }
  }, 15000);

  it('offers Call on a row only when calls are available', async () => {
    const view = mount({ capabilities: ALL, calls: true });
    expect(await screen.findByRole('button', { name: 'Call Jordan Lee' })).toBeTruthy();
    view.unmount();

    mount({ capabilities: ALL, calls: false });
    await screen.findByText('Jordan Lee');
    expect(screen.queryByRole('button', { name: 'Call Jordan Lee' }) === null).toBe(true);
    expect(await screen.findByRole('button', { name: 'Email Jordan Lee' })).toBeTruthy();
  }, 15000);

  it('shows presence with the presence capability and not without', async () => {
    const view = mount({ capabilities: ALL });
    await screen.findByText('Jordan Lee');
    expect(screen.getAllByText(STATUS).length).toBeGreaterThan(0);
    view.unmount();

    mount({ capabilities: ALL.filter((c) => c !== 'presence') });
    await screen.findByText('Jordan Lee');
    expect(screen.queryAllByText(STATUS)).toHaveLength(0);
  }, 15000);

  it('gives a guest no New group chat', async () => {
    mount({ capabilities: ALL, role: 'guest' });
    await screen.findByRole('heading', { level: 1, name: 'Collaborators' });
    expect(screen.queryByRole('button', { name: /New group chat/ }) === null).toBe(true);
  }, 15000);
});

describe('the sidebar marks the list that is open', () => {
  it('puts aria-current on the chosen department', async () => {
    mount({ capabilities: ALL, departmentId: ENGINEERING_DEPARTMENT_ID, sidebar: true });
    await screen.findByRole('heading', { level: 1, name: 'Engineering' }, { timeout: 4000 });
    const menu = screen.getByRole('navigation', { name: 'Contacts' });
    await within(menu).findByText('Departments');
    const current = Array.from(menu.querySelectorAll('[aria-current="page"]'));
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain('Engineering');
  }, 15000);

  it('puts aria-current on the chosen group and the chosen team', async () => {
    mount({ capabilities: ALL, sidebar: true });
    await screen.findByText('Jordan Lee');
    const menu = await screen.findByRole('navigation', { name: 'Contacts' });
    const heading = await within(menu).findByText('Groups');
    const group = heading.parentElement!.querySelector('button')!;
    await userEvent.click(group);
    expect(group.getAttribute('aria-current')).toBe('page');
    expect(menu.querySelectorAll('[aria-current="page"]')).toHaveLength(1);

    const teamHeading = within(menu).getByText('Teams');
    const team = teamHeading.parentElement!.querySelector('button')!;
    await userEvent.click(team);
    expect(team.getAttribute('aria-current')).toBe('page');
    expect(group.getAttribute('aria-current')).toBeNull();
  }, 15000);
});
