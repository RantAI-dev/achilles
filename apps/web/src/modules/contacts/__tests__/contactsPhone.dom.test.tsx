import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../lib/phone';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { createRef, useEffect } from 'react';
import { PhoneTitleBar } from '../../../components/layout/phone/PhoneTitleBar';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { ContactsModule } from '../ContactsModule';
import { useContactsStore } from '../contactsStore';
import { directoryRoutes, listedPeople, mountDirectory } from './directoryHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
});

afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
});

describe('Contacts on a phone', () => {
  it('switches lists from the Contacts menu, and opens the profile as a page with a back button', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], sidebar: true, titleBar: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'Contacts' })).toBeTruthy();
    // The lists live in the ☰ drawer's Contacts menu, so there is no list pill on the page.
    expect(screen.queryByRole('button', { name: /^Show list/ }) === null).toBe(true);
    fireEvent.click(within(await screen.findByRole('navigation', { name: 'Contacts' })).getByRole('button', { name: /^Engineering/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Engineering' })).toBeTruthy();

    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    expect(await screen.findByRole('complementary', { name: 'Jordan Lee profile' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(screen.queryByRole('complementary', { name: /profile$/ }) === null).toBe(true);
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('makes the profile a page: browser back closes it, the list is inert, and focus moves in and back', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    const row = await screen.findByRole('button', { name: /Jordan Lee/, pressed: false });
    const entries = window.history.length;
    await userEvent.click(row);
    const page = await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    await tick(20);
    expect(document.activeElement).toBe(page);
    expect(row.closest('[inert]') !== null).toBe(true);
    expect(window.history.length).toBe(entries + 1);

    window.history.back();
    await tick(50);
    expect(screen.queryByRole('complementary', { name: /profile$/ }) === null).toBe(true);
    expect(row.closest('[inert]') === null).toBe(true);
    expect(document.activeElement).toBe(row);
  }, 15000);

  it('shows the copy-email button on a phone', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    const copy = await screen.findByRole('button', { name: 'Copy email' });
    expect(copy.className).toContain('max-md:opacity-100');
  }, 15000);

  it('takes focus into the Add contact sheet and lets browser back close it', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], tab: 'external' });
    const add = await screen.findByRole('button', { name: 'Add contact' });
    const entries = window.history.length;
    fireEvent.click(add);
    const sheet = await screen.findByRole('dialog');
    await tick(50);
    // Opening the sheet pushes one history entry, so browser back has something to close.
    expect(window.history.length).toBe(entries + 1);
    expect(sheet.getAttribute('aria-modal')).toBe('true');
    expect(sheet.contains(document.activeElement)).toBe(true);

    window.history.back();
    await tick(50);
    expect(screen.queryByRole('dialog') === null).toBe(true);
  }, 15000);

  it('searches contacts from the Search button at the top, and Cancel closes the field', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], titleBar: true });
    await screen.findByRole('heading', { level: 1, name: 'Contacts' });
    expect(screen.queryByRole('button', { name: 'Search people' }) === null).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
    const field = await screen.findByRole('textbox', { name: 'Search people' });
    await userEvent.type(field, 'Jordan');
    expect(listedPeople().every((name) => name.includes('Jordan'))).toBe(true);
    expect(listedPeople().length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Search people' }) === null).toBe(true));
    expect(listedPeople().length).toBeGreaterThan(1);
  }, 15000);

  it('closes the search field on browser back', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], titleBar: true });
    await screen.findByRole('heading', { level: 1, name: 'Contacts' });
    fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
    await screen.findByRole('textbox', { name: 'Search people' });
    await tick(20);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search people' }), 'Jordan');
    expect(listedPeople().length).toBe(1);
    window.history.back();
    await tick(50);
    expect(screen.queryByRole('textbox', { name: 'Search people' }) === null).toBe(true);
    // Nothing on screen says the list is filtered any more, so it is whole again.
    expect(listedPeople().length).toBeGreaterThan(1);
  }, 15000);

  it('opens a search result as its profile, and Back returns to the results with the query kept', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], titleBar: true });
    await screen.findByRole('heading', { level: 1, name: 'Contacts' });
    fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Search people' }), 'Jordan');
    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    expect(await screen.findByRole('complementary', { name: 'Jordan Lee profile' })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(screen.queryByRole('complementary', { name: /profile$/ }) === null).toBe(true);
    const field = screen.getByRole('textbox', { name: 'Search people' }) as HTMLInputElement;
    expect(field.value).toBe('Jordan');
    expect(listedPeople().every((name) => name.includes('Jordan'))).toBe(true);
  }, 15000);

  it('leaves the org chart for the list when Search opens there', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], tab: 'org', chart: true, titleBar: true });
    await screen.findByRole('button', { name: 'Search contacts' });
    fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
    const field = await screen.findByRole('textbox', { name: 'Search people' });
    await userEvent.type(field, 'Jordan');
    expect(listedPeople().length).toBeGreaterThan(0);
    expect(listedPeople().every((name) => name.includes('Jordan'))).toBe(true);
  }, 15000);

  it('floats New group chat on lists of people, and keeps it out of the header row', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    const fab = await screen.findByRole('button', { name: 'New group chat' });
    expect(fab.className).toContain('rounded-full');
    expect(fab.className).toContain('bottom-[calc(var(--phone-tab-clear,18px)-2px)]');
    expect(fab.textContent).toBe('New group chat');
    expect(fab.closest('header') === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add contact' }) === null).toBe(true);
  }, 15000);

  it('hides the floating button behind the profile page', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    await screen.findByRole('button', { name: 'New group chat' });
    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    expect(screen.queryByRole('button', { name: 'New group chat' }) === null).toBe(true);
  }, 15000);

  it('floats Add contact on External and opens the form as a bottom sheet', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], tab: 'external' });
    expect(screen.queryByRole('button', { name: 'New group chat' }) === null).toBe(true);
    const fab = await screen.findByRole('button', { name: 'Add contact' });
    expect(fab.className).toContain('rounded-full');
    fireEvent.click(fab);
    const sheet = await screen.findByRole('dialog');
    await tick(50);
    expect(sheet.getAttribute('aria-modal')).toBe('true');
    expect(within(sheet).getByLabelText('Email address')).toBeTruthy();

    window.history.back();
    await tick(50);
    expect(screen.queryByRole('dialog') === null).toBe(true);
  }, 15000);

  it('has no floating button on AI agents', async () => {
    const features = ['contacts', 'contacts.departments', 'chat', 'agents'];
    const { runtime, calls } = scriptedRuntime(
      {
        ...directoryRoutes(),
        'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      },
      { migrated: features }
    );
    // No session gate here: the routes answer only once the runtime holds the capabilities.
    runtime.setCapabilities(features);
    const dataSource: WorkspaceDataSource = {
      id: 'contacts-phone-agents',
      mode: 'api',
      loadInitialSnapshot: () => seedWorkspaceDataSource.loadInitialSnapshot(),
    } as WorkspaceDataSource;
    function OpenAgents() {
      const { setContactsTab } = useAchilles();
      useEffect(() => setContactsTab('agents'), [setContactsTab]);
      return null;
    }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={dataSource}>
              <OpenAgents />
              <PhoneTitleBar module="contacts" drawerOpen={false} onOpenDrawer={() => {}} openerRef={createRef()} />
              <ContactsModule />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await screen.findByRole('heading', { level: 1, name: 'AI agents' });
    // Departments are loaded, so only the AI agents list can be what hides the Org chart button.
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('GET /v1/departments'))).toBe(true));
    await tick(50);
    expect(screen.queryByRole('button', { name: 'New group chat' }) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add contact' }) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Org chart' }) === null).toBe(true);
  }, 15000);

  it('names the list in the title bar', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], tab: 'external', titleBar: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'External' })).toBeTruthy();
  }, 15000);

  it('puts the Org chart button in the title bar, and it toggles the chart', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], titleBar: true });
    const chart = await screen.findByRole('button', { name: 'Org chart' });
    expect(chart.closest('header') !== null).toBe(true);
    expect(chart.getAttribute('aria-pressed')).toBe('false');
    // It sits left of Search.
    const search = screen.getByRole('button', { name: 'Search contacts' });
    expect(chart.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(chart);
    expect(await screen.findByRole('heading', { level: 1, name: 'Org chart' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Org chart' }).getAttribute('aria-pressed')).toBe('true');
    // The chart picks a department, so it offers no group chat.
    expect(screen.queryByRole('button', { name: 'New group chat' }) === null).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Org chart' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Contacts' })).toBeTruthy();
  }, 15000);

  it('hides the title bar extras while the search is open', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], titleBar: true });
    const chart = await screen.findByRole('button', { name: 'Org chart' });
    fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
    await screen.findByRole('textbox', { name: 'Search people' });
    expect(chart.parentElement?.className).toContain('invisible');
  }, 15000);

  it('has no Org chart button on External', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'], tab: 'external', titleBar: true });
    await screen.findByRole('heading', { level: 1, name: 'External' });
    expect(screen.queryByRole('button', { name: 'Org chart' }) === null).toBe(true);
  }, 15000);

  it('names the server team directory once, in the title bar, and Search moves into its own field', async () => {
    window.history.replaceState(null, '', '/contacts');
    useContactsStore.setState({ teamsDirectory: true });
    try {
      mountDirectory({
        capabilities: ['contacts', 'contacts.departments', 'chat', 'tasks'],
        tab: 'teams',
        titleBar: true,
        routes: { 'GET /v1/work-teams': () => Response.json({ data: [], nextCursor: null }) },
      });
      expect((await screen.findByRole('heading', { level: 1, name: 'Teams' })).closest('header') !== null).toBe(true);
      const field = await screen.findByRole('searchbox', { name: 'Search teams' });
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      await screen.findByText(/No teams yet/);
      expect(screen.getAllByRole('button', { name: 'New team' })).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Search contacts' }));
      await waitFor(() => expect(document.activeElement).toBe(field));
      expect(screen.queryByRole('button', { name: 'Cancel' }) === null).toBe(true);
    } finally {
      useContactsStore.setState({ teamsDirectory: false });
      window.history.replaceState(null, '', '/');
    }
  }, 15000);
});
