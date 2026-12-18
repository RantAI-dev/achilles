import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { CURRENT_USER_ID } from '../../../data/seedData';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';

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

let app: ReturnType<typeof useAchilles>;
function ExposeApp() {
  app = useAchilles();
  return null;
}

function mountShell(path: string) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MODULES} migrated={MODULES}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <ExposeApp />
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
const nameRow = () => screen.findByRole('button', { name: /Alex Morgan/ });
const barRow = () => screen.findByRole('button', { name: /^Bottom bar/ });
const pageOpen = () => screen.queryByRole('dialog', { name: 'Bottom bar', hidden: true }) !== null;

async function openPage() {
  fireEvent.click(opener());
  fireEvent.click(await nameRow());
  fireEvent.click(await barRow());
  return within(await screen.findByRole('dialog', { name: 'Bottom bar' }));
}

/** happy-dom has no real history traversal: put the previous entry back and announce it. */
const browserBack = (path: string, state: unknown = null) =>
  act(async () => {
    window.history.replaceState(state, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });

// happy-dom never ends a CSS animation, and a closing page waits for its own before it goes.
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  setPhone(true);
  document.head.append(noMotion);
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  window.localStorage.clear();
});

describe('the Bottom bar page', () => {
  it('You → Bottom bar sets the bar size, and More goes away once every shown app fits', async () => {
    mountShell('/home');
    await userEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    fireEvent.click(await nameRow());
    fireEvent.click(await barRow());
    const page = await screen.findByRole('dialog', { name: 'Bottom bar' });
    fireEvent.click(within(page).getByRole('button', { name: '3' }));
    // The open drawer hides the page from role queries, so read the bar's buttons directly.
    const bar = () =>
      [...document.querySelectorAll('nav[aria-label="Primary navigation"] button')].map((b) => b.getAttribute('aria-label'));
    expect(bar()).toEqual(['Home', expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/), 'More apps']);
    for (const name of ['Calendar', 'Work']) {
      fireEvent.click(within(page).getByRole('switch', { name: `Show ${name} on the bar` }));
    }
    expect(bar()).toEqual(['Home', expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/)]);
    fireEvent.click(within(page).getByRole('switch', { name: 'Show Home on the bar' }));
    expect(bar()).toEqual([expect.stringMatching(/^Chat/), expect.stringMatching(/^Mail/)]);
    fireEvent.click(within(page).getByRole('button', { name: /Reset to default/ }));
    expect(bar()).toHaveLength(5);
  });

  it('takes focus, and gives it back to its row on Esc', async () => {
    mountShell('/tasks');
    await openPage();
    const page = () => screen.getByRole('dialog', { name: 'Bottom bar' });
    await waitFor(() => expect(page().contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement?.textContent?.startsWith('Bottom bar')).toBe(true), { timeout: 3000 });
    expect(opener().getAttribute('aria-expanded')).toBe('true');
  });

  it('closes alone on browser back, and does not come back with the drawer', async () => {
    mountShell('/tasks');
    fireEvent.click(opener());
    fireEvent.click(await nameRow());
    const row = await barRow();
    await waitFor(() => expect(window.history.state !== null).toBe(true));
    const you = window.history.state;
    fireEvent.click(row);
    await screen.findByRole('dialog', { name: 'Bottom bar' });
    await browserBack('/tasks', you);
    await waitFor(() => expect(pageOpen()).toBe(false), { timeout: 3000 });
    expect(screen.queryByRole('dialog', { name: 'You' }) !== null).toBe(true);
    expect(opener().getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(await barRow());
    await screen.findByRole('dialog', { name: 'Bottom bar' });
    await browserBack('/calendar');
    await waitFor(() => expect(opener().getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(opener());
    await nameRow();
    expect(pageOpen()).toBe(false);
  });

  it('opens the app that is tapped and keeps its route', async () => {
    mountShell('/tasks');
    const page = await openPage();
    // The preview above the list, which is inert, has a Chat button too.
    fireEvent.click(page.getAllByRole('button', { name: /^Chat/ }).at(-1)!);
    await waitFor(() => expect(app.activeModule).toBe('chat'));
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(window.location.pathname).toBe('/chat');
    expect(opener().getAttribute('aria-expanded')).toBe('false');
    await browserBack('/tasks');
    expect(app.activeModule).toBe('tasks');
  });

  it('takes both pages out of the history when a pick closes them on the same route', async () => {
    const go = spyOn(window.history, 'go').mockImplementation(() => {});
    try {
      mountShell('/tasks');
      const page = await openPage();
      fireEvent.click(page.getAllByRole('button', { name: /^Work\b/ }).at(-1)!);
      await waitFor(() => expect(go.mock.calls).toEqual([[-2]]));
    } finally {
      go.mockRestore();
    }
  });

  it('moves a row with the arrow keys and says where it went', async () => {
    mountShell('/tasks');
    const page = await openPage();
    const grip = () => page.getByRole('button', { name: 'Move Home' });
    act(() => grip().focus());
    fireEvent.keyDown(grip(), { key: 'ArrowDown' });
    expect(page.getAllByRole('switch')[1].getAttribute('aria-label')).toBe('Show Home on the bar');
    expect(document.activeElement === grip()).toBe(true);
    expect(page.queryByText(/^Home moved to position 2 of \d+$/) !== null).toBe(true);
  });

  it('ignores the Search entry an older arrangement saved', () => {
    const prefs = { order: ['search', 'mail', 'home'], hidden: ['search'], barSize: 3 };
    window.localStorage.setItem(`achilles.rail.v1.${CURRENT_USER_ID}`, JSON.stringify(prefs));
    mountShell('/tasks');
    const bar = within(screen.getByRole('navigation', { name: 'Primary navigation' })).getAllByRole('button');
    expect(bar.map((b) => b.getAttribute('data-bar-item'))).toEqual(['mail', 'home', 'chat', 'more']);
  });

  it('shows the unread count of a hidden app on its row and on the way there', async () => {
    window.localStorage.setItem(`achilles.rail.v1.${CURRENT_USER_ID}`, JSON.stringify({ order: [], hidden: ['mail'] }));
    mountShell('/tasks');
    fireEvent.click(opener());
    for (const next of [nameRow, barRow]) {
      const row = await next();
      expect(/\d+ unread in hidden apps/.test(row.textContent ?? '')).toBe(true);
      fireEvent.click(row);
    }
    const page = within(await screen.findByRole('dialog', { name: 'Bottom bar' }));
    expect(page.queryByRole('button', { name: /^Mail \d+ unread$/ }) !== null).toBe(true);
  });
});
