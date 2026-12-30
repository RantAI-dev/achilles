import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { AchillesShell } from '../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider } from '../../../store/AchillesContext';
import { installBrowserHistory } from '../../../test/browserHistory';
import { tick } from '../../../auth/__tests__/fakeServer';

const originalMatchMedia = window.matchMedia;
const MODULES = ['home', 'chat', 'mail', 'tasks', 'contacts', 'contacts.departments'];

function setPhone() {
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
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  window.localStorage.clear();
});

const tabBar = () => screen.queryByRole('navigation', { name: 'Primary navigation' });
const menuButton = () => screen.queryByRole('button', { name: /^Open menu/, hidden: true });

describe('the phone shell around a contact profile', () => {
  it('hides the title bar and tab bar while the profile page is open, and brings them back', async () => {
    setPhone();
    window.history.replaceState(null, '', '/contacts');
    render(
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={MODULES} migrated={MODULES}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <AchillesShell />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    );
    const row = await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }, { timeout: 4000 });
    expect(tabBar() === null).toBe(false);
    expect(menuButton() === null).toBe(false);

    await userEvent.click(row);
    await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    await waitFor(() => expect(tabBar() === null).toBe(true));
    expect(menuButton() === null).toBe(true);
    // Tab has nowhere to go but the page itself: no shell button outside it is left to reach.
    const outside = Array.from(document.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]')).filter(
      (el) => !el.closest('[data-contact-profile], [inert], [aria-hidden="true"]')
    );
    expect(outside.map((el) => el.getAttribute('aria-label') ?? el.textContent)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    await tick(50);
    await waitFor(() => expect(tabBar() === null).toBe(false));
    expect(menuButton() === null).toBe(false);
  }, 20000);

  it.each([
    ['Message', /^\/chat/],
    ['Call', /^\/chat/],
    ['Email', /^\/mail/],
    ['Calendar', /^\/calendar/],
  ])('keeps one entry for Contacts when a profile opens %s, so Back leads straight to the profile', async (action, address) => {
    setPhone();
    const browser = installBrowserHistory('/', '/contacts');
    const modules = [...MODULES, 'calendar'];
    const view = render(
      <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={modules} migrated={modules}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <AchillesShell />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    );
    try {
      await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }, { timeout: 4000 }));
      const profile = await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
      await browser.settle();
      expect(browser.depth()).toBe(2);
      await userEvent.click(within(profile).getByRole('button', { name: new RegExp(action) }));
      await waitFor(() => expect(browser.address()).toMatch(address));
      await browser.settle();

      expect(browser.entries().filter((entry) => entry.url === '/contacts')).toHaveLength(1);
      for (let left = browser.depth() - 1; left > 0; left -= 1) await browser.back();
      expect(browser.address()).toBe('/contacts');
      await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
      await browser.settle();
      expect(browser.depth()).toBe(2);
      await browser.back();
      expect(screen.queryByRole('complementary', { name: 'Jordan Lee profile' }) === null).toBe(true);
      await browser.back();
      expect(browser.address()).toBe('/');
    } finally {
      view.unmount();
      browser.restore();
    }
  }, 20000);
});
