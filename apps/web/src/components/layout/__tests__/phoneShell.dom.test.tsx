import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { CURRENT_USER_ID } from '../../../data/seedData';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { setActiveConversationId } from '../../../modules/chat/state/chatNav';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { closesMenuSheet } from '../phone/PhoneDrawer';

const originalMatchMedia = window.matchMedia;
const MODULES = ['home', 'calendar', 'chat', 'mail', 'tasks', 'copilot', 'search'];

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY ? phone : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

function mountShell(path: string, modules = MODULES, mode: 'api' | 'demo' = 'api') {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode, hybrid: false }} capabilities={modules} migrated={modules}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

const tabBar = () => screen.queryByRole('navigation', { name: 'Primary navigation' });

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  window.localStorage.clear();
});

describe('phone shell', () => {
  it('swaps the rail, breadcrumb and top bar icons for a slim title bar and a tab bar led by Home', () => {
    setPhone(true);
    mountShell('/calendar');
    expect(screen.queryByLabelText(/^(Show|Hide) module menu$/)).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
    const tabs = within(tabBar() as HTMLElement).getAllByRole('button');
    expect(tabs[0].getAttribute('aria-label')).toBe('Home');
    expect(tabs.at(-2)?.getAttribute('aria-label')).toBe('Search');
    expect(tabs.at(-1)?.getAttribute('aria-label')).toBe('More apps');
    expect(tabs).toHaveLength(6);
    expect(screen.getByRole('heading', { level: 1, name: 'Calendar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Copilot' })).toBeTruthy();
  });

  it('keeps the desktop rail and breadcrumb, with no tab bar, above the phone width', () => {
    setPhone(false);
    mountShell('/calendar');
    expect(screen.getByLabelText('Hide module menu')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
    expect(screen.queryByLabelText('More apps')).toBeNull();
  });

  it('opens a side drawer from the menu button with the profile, the app menu and the settings', async () => {
    setPhone(true);
    mountShell('/mail');
    const opener = screen.getByRole('button', { name: /^Open menu/ });
    expect(opener.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(opener);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Folders')).toBeTruthy();
    const settings = within(drawer).getByRole('region', { name: 'Settings' });
    expect(within(settings).getByRole('group', { name: 'Theme' })).toBeTruthy();
  });

  it('picking a folder in the drawer closes it', async () => {
    setPhone(true);
    mountShell('/mail');
    await userEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    const drawer = await screen.findByRole('dialog');
    // A plain click: vaul reads computed transforms on pointer release, which happy-dom lacks.
    fireEvent.click(within(drawer).getByRole('button', { name: /Starred/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Open menu/ }).getAttribute('aria-expanded')).toBe('false'));
  });

  it('a rightward swipe across the page opens the drawer; a vertical drag does not', async () => {
    setPhone(true);
    mountShell('/tasks');
    const page = screen.getByRole('main');
    const swipe = (x2: number, y2: number) => {
      fireEvent.touchStart(page, { touches: [{ clientX: 80, clientY: 300 }] });
      fireEvent.touchMove(page, { touches: [{ clientX: x2, clientY: y2 }] });
      fireEvent.touchEnd(page, { changedTouches: [{ clientX: x2, clientY: y2 }] });
    };
    swipe(90, 500);
    expect(screen.queryByRole('dialog')).toBeNull();
    swipe(220, 310);
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('More lists only the apps that do not fit on the bar', async () => {
    setPhone(true);
    mountShell('/home');
    await userEvent.click(screen.getByLabelText('More apps'));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('button', { name: /^Tasks/ })).toBeTruthy();
    for (const name of ['Home', 'Calendar', 'Chat', 'Mail']) {
      expect(within(sheet).queryByRole('button', { name: new RegExp(`^${name}`) })).toBeNull();
    }
  });

  it('leaves hidden apps off the bar and out of More, and puts a dot on the menu button for their unread', async () => {
    setPhone(true);
    const prefs = { order: ['mail', 'calendar', 'chat', 'tasks'], hidden: ['mail'], barSize: 3 };
    window.localStorage.setItem(`achilles.rail.v1.${CURRENT_USER_ID}`, JSON.stringify(prefs));
    mountShell('/home');
    const tabs = within(tabBar() as HTMLElement).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? '');
    expect(tabs.some((name) => name.startsWith('Mail'))).toBe(false);
    expect(screen.queryByRole('button', { name: 'Open menu, a hidden app has unread messages' }) !== null).toBe(true);
    await userEvent.click(screen.getByLabelText(/^More apps/));
    const sheet = within(await screen.findByRole('dialog'));
    expect(sheet.queryByRole('button', { name: /^Tasks/ }) !== null).toBe(true);
    expect(sheet.queryByRole('button', { name: /^Mail/ }) !== null).toBe(false);
  });

  it('puts focus in the mail search when Search is picked in More', async () => {
    setPhone(true);
    window.localStorage.setItem(`achilles.rail.v1.${CURRENT_USER_ID}`, JSON.stringify({ order: [], hidden: [], barSize: 3 }));
    mountShell('/mail');
    await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });
    fireEvent.click(screen.getByLabelText(/^More apps/));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Search mail' }));
    await waitFor(() => expect(document.activeElement?.getAttribute('placeholder')).toBe('Search mail...'), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', hidden: true }));
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')?.startsWith('More apps')).toBe(true));
  });

  it('a desktop Reset keeps the bar size and the hidden Home of the phone', async () => {
    setPhone(false);
    const key = `achilles.rail.v1.${CURRENT_USER_ID}`;
    window.localStorage.setItem(key, JSON.stringify({ order: ['tasks', 'home', 'calendar', 'chat', 'mail'], hidden: ['home'], barSize: 4 }));
    mountShell('/calendar');
    fireEvent.click(screen.getByRole('button', { name: /^Apps/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Reset/ }));
    const saved = JSON.parse(window.localStorage.getItem(key)!);
    expect(saved.barSize).toBe(4);
    expect(saved.hidden).toEqual(['home']);
    expect(saved.order.indexOf('tasks')).toBeGreaterThan(saved.order.indexOf('mail'));
  });

  it('closes when Docs is picked in it, and opens again from Docs', async () => {
    setPhone(true);
    mountShell('/mail', [...MODULES, 'docs']);
    // The open drawer is modal and hides the page behind it from the accessibility tree.
    const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
    fireEvent.click(opener());
    const drawer = await screen.findByRole('dialog');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Requirements & Architecture' }));
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(opener());
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(opener().getAttribute('aria-expanded')).toBe('true');
  });

  it('lists no app menu in Docs, whichever app was open before', async () => {
    setPhone(true);
    mountShell('/mail', [...MODULES, 'docs']);
    const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
    fireEvent.click(opener());
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).queryByText('Folders') !== null).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Requirements & Architecture' }));
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(opener());
    expect(within(await screen.findByRole('dialog')).queryByText('Folders') === null).toBe(true);
  });

  it('browses months in the calendar drawer without closing it', async () => {
    setPhone(true);
    mountShell('/calendar');
    fireEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    const drawer = within(await screen.findByRole('dialog'));
    const month = () => drawer.getByRole('grid').getAttribute('aria-label');
    const before = month();
    fireEvent.click(drawer.getByRole('button', { name: /next month/i }));
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(month() === before).toBe(false);
    expect(screen.getByRole('button', { name: /^Open menu/, hidden: true }).getAttribute('aria-expanded')).toBe('true');
  });

  it('opens the team filter inside the Tasks drawer, where it can be tapped', async () => {
    setPhone(true);
    mountShell('/tasks');
    fireEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    const drawer = await screen.findByRole('dialog');
    // Not userEvent: vaul reads computed transforms on pointer release, which happy-dom lacks.
    const filter = within(drawer).getAllByRole('combobox')[0];
    fireEvent.mouseDown(filter);
    fireEvent.click(filter);
    const option = (await screen.findAllByRole('option'))[1];
    expect(drawer.contains(option)).toBe(true);
    fireEvent.click(option);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(screen.getByRole('button', { name: /^Open menu/, hidden: true }).getAttribute('aria-expanded')).toBe('true');
  });

  it('takes focus into the drawer, and gives it back to the menu button', async () => {
    setPhone(true);
    mountShell('/mail');
    const opener = screen.getByRole('button', { name: /^Open menu/ });
    act(() => opener.focus());
    fireEvent.click(opener);
    const drawer = await screen.findByRole('dialog');
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement === opener).toBe(true), { timeout: 3000 });
  });

  it('closes the More sheet when the page changes under it, as browser back does', async () => {
    setPhone(true);
    mountShell('/tasks');
    fireEvent.click(screen.getByLabelText(/^More apps/));
    expect((await screen.findByRole('dialog')) !== null).toBe(true);
    await act(async () => {
      window.history.replaceState(null, '', '/calendar');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const more = () => screen.getByRole('button', { name: /^More apps/, hidden: true });
    await waitFor(() => expect(more().getAttribute('aria-expanded')).toBe('false'));
  });

  it('keeps the bars when a link opens a conversation the user is not in', async () => {
    setPhone(true);
    mountShell('/chat', MODULES, 'demo');
    await screen.findByText(/David Kim/, {}, { timeout: 4000 });
    act(() => setActiveConversationId('conv-not-mine'));
    expect(tabBar() !== null).toBe(true);
    expect(screen.queryByPlaceholderText(/Search conversations/) !== null).toBe(true);
    act(() => setActiveConversationId(null));
  });

  it('stays open for theme and presence, and closes when a persona is picked', async () => {
    setPhone(true);
    mountShell('/mail', MODULES, 'demo');
    const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
    fireEvent.click(opener());
    const drawer = within(await screen.findByRole('dialog'));
    fireEvent.click(drawer.getByRole('button', { name: 'Dark' }));
    fireEvent.click(drawer.getByRole('button', { name: 'Busy' }));
    fireEvent.click(drawer.getByRole('button', { name: /^Switch persona/ }));
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(drawer.getByRole('button', { name: /Jordan Lee/ }));
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
  });

  it('asks for a second tap before it resets the demo data', async () => {
    setPhone(true);
    mountShell('/mail', MODULES, 'demo');
    const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
    fireEvent.click(opener());
    const drawer = within(await screen.findByRole('dialog'));
    fireEvent.click(drawer.getByRole('button', { name: 'Reset Demo Data' }));
    const armed = drawer.getByRole('button', { name: 'Tap again to erase your changes' });
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(armed);
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
  });

  it('the Search tab searches mail in Mail and opens the global search elsewhere', async () => {
    setPhone(true);
    const { unmount } = mountShell('/mail');
    // Compose steps aside while the search pill is open; the field itself is only hidden with CSS.
    const mailField = () => screen.queryByRole('button', { name: 'Compose' }) === null;
    await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });
    fireEvent.click(screen.getByRole('button', { name: 'Search mail' }));
    await waitFor(() => expect(mailField()).toBe(true));
    const field = screen.getByRole('textbox', { name: 'Search mail...' });
    act(() => field.blur());
    fireEvent.focusOut(field);
    fireEvent.click(await screen.findByRole('button', { name: 'Search mail' }));
    expect(document.activeElement === field).toBe(true);
    unmount();
    mountShell('/tasks');
    fireEvent.click(within(tabBar() as HTMLElement).getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('the desktop profile popup closes after a presence is picked', async () => {
    setPhone(false);
    mountShell('/mail', [...MODULES, 'presence']);
    fireEvent.click(screen.getByRole('button', { name: 'Profile, theme and persona switcher' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Busy' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Busy' }) === null).toBe(true));
  });

  it('New Space closes the drawer and leaves its dialog on the page', async () => {
    setPhone(true);
    mountShell('/workspace', [...MODULES, 'workspace']);
    fireEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'New Space' }));
    const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
    const dialog = await screen.findByRole('dialog', { name: 'Create Space' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true), { timeout: 3000 });
  });

  it('holds the chat list open on a phone, since the list is the page', () => {
    setPhone(true);
    mountShell('/chat');
    expect(screen.getByPlaceholderText(/Search conversations/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hides the tab bar while a text field has focus, so the keyboard and composer have the room', async () => {
    setPhone(true);
    mountShell('/chat');
    expect(tabBar()).not.toBeNull();
    const search = screen.getByPlaceholderText(/Search conversations/);
    act(() => search.focus());
    await waitFor(() => expect(tabBar()).toBeNull());
    act(() => search.blur());
    fireEvent.focusOut(search);
    await waitFor(() => expect(tabBar()).not.toBeNull());
  });
});

describe('phone shell helpers', () => {
  it('closes the menu sheet for picks, not for toggles or disclosures', () => {
    document.body.innerHTML = `
      <button id="pick"><span id="inner">Inbox</span></button>
      <button id="sw" role="switch">Layer</button>
      <button id="exp" aria-expanded="false">Group</button>
      <div id="plain">text</div>`;
    expect(closesMenuSheet(document.getElementById('inner'))).toBe(true);
    expect(closesMenuSheet(document.getElementById('sw'))).toBe(false);
    expect(closesMenuSheet(document.getElementById('exp'))).toBe(false);
    expect(closesMenuSheet(document.getElementById('plain'))).toBe(false);
  });
});
