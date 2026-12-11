import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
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

function mountShell(path: string) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MODULES} migrated={MODULES}>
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

  it('opens a side drawer from the menu button with the profile and the app menu, settings behind your name', async () => {
    setPhone(true);
    mountShell('/mail');
    const opener = screen.getByRole('button', { name: /^Open menu/ });
    expect(opener.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(opener);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Folders')).toBeTruthy();
    expect(within(drawer).queryByRole('group', { name: 'Theme' })).toBeNull();
    fireEvent.click(within(drawer).getByRole('button', { name: /Alex Morgan/ }));
    const you = await screen.findByRole('dialog', { name: 'You' });
    expect(within(you).getByRole('group', { name: 'Theme' })).toBeTruthy();
    // A theme pick applies in place and keeps the page open.
    fireEvent.click(within(you).getByRole('button', { name: 'Dark' }));
    expect(within(you).getByRole('button', { name: 'Dark' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'You' })).toBeTruthy();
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

  it('You → Bottom bar sets the bar size, and More goes away once every shown app fits', async () => {
    setPhone(true);
    mountShell('/home');
    await userEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Alex Morgan/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Bottom bar/ }));
    const page = await screen.findByRole('dialog', { name: 'Bottom bar' });
    fireEvent.click(within(page).getByRole('button', { name: '3' }));
    // The open drawer hides the page from role queries, so read the bar's buttons directly.
    const bar = () =>
      [...document.querySelectorAll('nav[aria-label="Primary navigation"] button')].map((b) => b.getAttribute('aria-label'));
    expect(bar()).toEqual(['Home', expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/), 'More apps']);
    for (const name of ['Calendar', 'Search', 'Tasks']) {
      fireEvent.click(within(page).getByRole('switch', { name: `Show ${name} on the bar` }));
    }
    expect(bar()).toEqual(['Home', expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/)]);
    fireEvent.click(within(page).getByRole('switch', { name: 'Show Home on the bar' }));
    expect(bar()).toEqual([expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/)]);
    fireEvent.click(within(page).getByRole('button', { name: /Reset to default/ }));
    expect(bar()).toHaveLength(6);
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
