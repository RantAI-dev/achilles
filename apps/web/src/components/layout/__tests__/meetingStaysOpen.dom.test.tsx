import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { environmentManager, focusManager } from '@tanstack/query-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../api/demoRuntime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import { clearPersistedWorkspace } from '../../../data/persistence';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { setActiveMeetingId } from '../../../modules/meetings/state/meetingsNav';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { installBrowserHistory } from '../../../test/browserHistory';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const FIND = { timeout: 8000 };

function shellRuntime() {
  return createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demoRuntime!);
}

async function createRoom(title: string): Promise<string> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const res = await demoRuntime!.fetch('/v1/meetings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, kind: 'instant', participantIds: [JORDAN_ID] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function mountShell() {
  clearPersistedWorkspace();
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={shellRuntime()}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <AchillesShell />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

async function joinOpenMeeting(user: ReturnType<typeof userEvent.setup>, title: string) {
  expect(await screen.findByRole('heading', { name: title }, FIND)).toBeTruthy();
  await user.click(await screen.findByRole('button', { name: 'Join meeting' }, FIND));
  expect(await screen.findByRole('button', { name: 'Leave meeting' }, FIND)).toBeTruthy();
}

async function railGo(user: ReturnType<typeof userEvent.setup>, label: string) {
  const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
  await user.click(within(nav).getByRole('button', { name: label }));
}

const meetingWindow = () => screen.findByRole('region', { name: 'Meeting window' }, FIND);

const originalMatchMedia = window.matchMedia;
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
    }) as MediaQueryList) as typeof window.matchMedia;
}

beforeEach(() => {
  environmentManager.setIsServer(() => false);
  focusManager.setFocused(true);
  setActiveMeetingId(null);
});

afterEach(async () => {
  cleanup();
  resetAllStores();
  demoRuntime!.fetch.reset();
  window.matchMedia = originalMatchMedia;
  window.localStorage.clear();
  environmentManager.setIsServer(() => typeof window === 'undefined' || 'Deno' in globalThis);
  focusManager.setFocused(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('a meeting in the shell stays open across navigation', () => {
  it('survives the rail and Docs mode reached from the command palette', async () => {
    const user = userEvent.setup();
    const id = await createRoom('Shell Stay Room');
    setActiveMeetingId(id);
    window.history.replaceState(null, '', '/meetings');
    mountShell();
    await joinOpenMeeting(user, 'Shell Stay Room');

    await railGo(user, 'Home');
    expect(await meetingWindow()).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Back to meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, FIND)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: /^Search or jump to/ }, FIND));
    await user.click(await screen.findByText('Open Product Requirements (REQUIREMENTS.md)', undefined, FIND));
    expect(await meetingWindow()).toBeTruthy();

    await railGo(user, 'Meetings');
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, FIND)).toBeTruthy();
    expectAbsent(screen.queryByRole('region', { name: 'Meeting window' }));
  }, 30000);

  it('survives browser Back and Forward', async () => {
    const user = userEvent.setup();
    const id = await createRoom('Shell History Room');
    setActiveMeetingId(id);
    const history = installBrowserHistory('/meetings');
    try {
      mountShell();
      await joinOpenMeeting(user, 'Shell History Room');

      await railGo(user, 'Home');
      expect(await meetingWindow()).toBeTruthy();

      await history.back();
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, FIND)).toBeTruthy();
      expectAbsent(screen.queryByRole('region', { name: 'Meeting window' }));

      await history.forward();
      expect(await meetingWindow()).toBeTruthy();
    } finally {
      history.restore();
    }
  }, 30000);

  it('survives the phone list at phone width', async () => {
    const user = userEvent.setup();
    const id = await createRoom('Shell Phone Room');
    setActiveMeetingId(id);
    setPhone(true);
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    try {
      window.history.replaceState(null, '', '/meetings');
      mountShell();
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, FIND));
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, FIND)).toBeTruthy();

      await user.click(await screen.findByRole('button', { name: 'Back to meetings' }, FIND));
      expect(await meetingWindow()).toBeTruthy();

      await user.click(screen.getByRole('button', { name: 'Back to meeting' }));
      expect(await screen.findByRole('button', { name: 'Back to meetings' }, FIND)).toBeTruthy();
      await waitFor(() => expectAbsent(screen.queryByRole('region', { name: 'Meeting window' })), FIND);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    }
  }, 30000);
});
