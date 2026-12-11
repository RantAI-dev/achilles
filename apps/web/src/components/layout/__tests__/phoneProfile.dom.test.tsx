import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { SessionContext } from '../../../auth/SessionContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { ignoreTapsAbove } from '../phone/overSheets';

const originalMatchMedia = window.matchMedia;
const MODULES = ['home', 'calendar', 'chat', 'mail', 'tasks', 'copilot', 'search', 'presence', 'docs'];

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

function mountShell(path: string, mode: 'api' | 'demo' = 'demo', signOut = async () => {}) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode, hybrid: false }} capabilities={MODULES} migrated={MODULES}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <SessionContext.Provider value={{ me: null, signOut }}>
          <TooltipProvider>
            <ExposeApp />
            <AchillesShell />
          </TooltipProvider>
        </SessionContext.Provider>
      </AchillesProvider>
    </AccessProvider>
  );
}

const opener = () => screen.getByRole('button', { name: /^Open menu/, hidden: true });
const drawerOpen = () => opener().getAttribute('aria-expanded') === 'true';
const youOpen = () => screen.queryByRole('dialog', { name: 'You', hidden: true }) !== null;
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

async function openYou() {
  fireEvent.click(opener());
  fireEvent.click(await screen.findByRole('button', { name: /Alex Morgan/ }));
  return within(await screen.findByRole('dialog', { name: 'You' }));
}

/** happy-dom has no real history traversal: put the previous entry back and announce it. */
const browserBack = (path: string) =>
  act(async () => {
    window.history.replaceState(null, '', path);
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

describe('the You page', () => {
  it('takes focus, and gives it back to your name on Esc', async () => {
    mountShell('/tasks');
    await openYou();
    const page = () => screen.getByRole('dialog', { name: 'You' });
    await waitFor(() => expect(page().contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(/Alex Morgan/.test(document.activeElement?.textContent ?? '')).toBe(true), { timeout: 3000 });
    expect(drawerOpen()).toBe(true);
  });

  it('closes alone on browser back, and does not come back with the drawer', async () => {
    mountShell('/tasks');
    await openYou();
    await browserBack('/tasks');
    await waitFor(() => expect(youOpen()).toBe(false), { timeout: 3000 });
    expect(drawerOpen()).toBe(true);

    fireEvent.click(await screen.findByRole('button', { name: /Alex Morgan/ }));
    await screen.findByRole('dialog', { name: 'You' });
    await browserBack('/calendar');
    await waitFor(() => expect(drawerOpen()).toBe(false));
    fireEvent.click(opener());
    await screen.findByRole('button', { name: /Alex Morgan/ });
    expect(youOpen()).toBe(false);
  });

  it('stays open for status and theme', async () => {
    mountShell('/tasks');
    const you = await openYou();
    fireEvent.click(you.getByRole('button', { name: 'Dark' }));
    fireEvent.click(you.getByRole('button', { name: 'Busy' }));
    await settle();
    expect(you.getByRole('button', { name: 'Busy' }).getAttribute('aria-pressed')).toBe('true');
    expect(you.getByRole('button', { name: 'Dark' }).getAttribute('aria-pressed')).toBe('true');
    expect(youOpen() && drawerOpen()).toBe(true);
  });

  it('closes with the drawer when a persona is picked', async () => {
    mountShell('/tasks');
    const you = await openYou();
    fireEvent.click(you.getByRole('button', { name: /^Switch persona/ }));
    fireEvent.click(you.getByRole('button', { name: /Jordan Lee/ }));
    await waitFor(() => expect(youOpen() || drawerOpen()).toBe(false), { timeout: 3000 });
  });

  it('closes with the drawer when Docs is picked', async () => {
    mountShell('/tasks');
    fireEvent.click((await openYou()).getByRole('button', { name: 'Requirements & Architecture' }));
    await waitFor(() => expect(youOpen() || drawerOpen()).toBe(false), { timeout: 3000 });
    expect(app.appMode).toBe('docs');
  });

  it('asks for a second tap before it resets the demo data', async () => {
    mountShell('/tasks');
    const you = await openYou();
    fireEvent.click(you.getByRole('button', { name: 'Reset demo data' }));
    await settle();
    expect(youOpen() && drawerOpen()).toBe(true);
    fireEvent.click(you.getByRole('button', { name: 'Tap again to erase your changes' }));
    await waitFor(() => expect(youOpen() || drawerOpen()).toBe(false), { timeout: 3000 });
  });

  it('closes with the drawer on Sign out, and ends the session', async () => {
    let signedOut = 0;
    mountShell('/tasks', 'api', async () => {
      signedOut += 1;
    });
    fireEvent.click((await openYou()).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(youOpen() || drawerOpen()).toBe(false), { timeout: 3000 });
    expect(signedOut).toBe(1);
  });
});

describe('ignoreTapsAbove', () => {
  const tap = (html: string) => {
    const host = document.createElement('div');
    host.innerHTML = html;
    const e = new CustomEvent('x', { cancelable: true, detail: { originalEvent: { target: host.querySelector('b') } } });
    ignoreTapsAbove(e as never);
    return e.defaultPrevented;
  };
  it('keeps a sheet open under a tap on a toast or the call card, not under one on the page', () => {
    expect(tap('<ol data-sonner-toaster><li><b></b></li></ol>')).toBe(true);
    expect(tap('<div data-call-overlay><b></b></div>')).toBe(true);
    expect(tap('<main><b></b></main>')).toBe(false);
  });
});
