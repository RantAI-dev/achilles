import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { ProfileCardHost } from '../ProfileCardHost';
import { useProfileCardStore } from '../profileCardStore';

const PERSON = '0193b2c4-0000-7000-8000-00000000beef';
const AVAILABILITY_KEY = `GET /v1/calendar/availability/${PERSON}`;

function directory() {
  return {
    'GET /v1/contacts/directory?limit=200': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, jobTitle: '', role: 'owner', teamIds: [], departmentId: null, managerId: null, timeZone: null, workingHours: null },
          { id: PERSON, displayName: 'Chris Morgan', email: 'chris@rantai.test', jobTitle: 'Product Manager', role: 'member', teamIds: [], departmentId: null, managerId: null, timeZone: null, workingHours: null },
        ],
        nextCursor: null,
      }),
  };
}

/** Shows the module the shell is on, so a test can see that "View Calendar" opened the Calendar. */
function ActiveModuleProbe() {
  const { activeModule } = useAchilles();
  return <p data-testid="active-module">{activeModule}</p>;
}

function mountCard(opts: { capabilities?: string[]; availability?: Route; openUserId?: string }) {
  const capabilities = opts.capabilities ?? ['contacts', 'calendar'];
  const routes: Record<string, Route> = {
    'GET /v1/auth/me': () => Response.json({ ...ME, capabilities }),
    'GET /v1/departments?limit=200': () => Response.json({ data: [], nextCursor: null }),
    ...directory(),
  };
  if (opts.availability) routes[AVAILABILITY_KEY] = opts.availability;
  const { runtime, calls } = scriptedRuntime(routes, { migrated: ['contacts', 'calendar'] });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <ActiveModuleProbe />
        <ProfileCardHost />
      </SessionGate>
    </QueryClientProvider>
  );
  act(() => useProfileCardStore.getState().open(opts.openUserId ?? PERSON));
  return { calls };
}

function statusRoute(status: string): Route {
  return () => Response.json({ userId: PERSON, status });
}

afterEach(async () => {
  cleanup();
  act(() => useProfileCardStore.getState().close());
  act(() => useCalendarUiStore.setState({ viewedUserId: null }));
  await tick(10);
});

describe('ProfileCard availability line', () => {
  const cases: [string, string][] = [
    ['available', 'Available'],
    ['in_meeting', 'In a meeting'],
    ['busy', 'Busy'],
    ['ooo', 'Out of office'],
  ];
  for (const [status, label] of cases) {
    it(`reads "${label}" for the ${status} status`, async () => {
      mountCard({ availability: statusRoute(status) });
      expect(await screen.findByText(label, {}, { timeout: 4000 })).toBeTruthy();
    });
  }

  it('shows nothing for an unknown status', async () => {
    const { calls } = mountCard({ availability: statusRoute('unknown') });
    await screen.findByRole('heading', { name: 'Chris Morgan' }, { timeout: 4000 });
    await waitFor(() => expect(calls.some((c) => c.key === AVAILABILITY_KEY)).toBe(true));
    for (const label of ['Available', 'In a meeting', 'Busy', 'Out of office', 'unknown']) {
      expectAbsent(screen.queryByText(label));
    }
  });

  it('shows nothing when the availability request fails', async () => {
    mountCard({ availability: () => envelope(503, 'unavailable') });
    await screen.findByRole('heading', { name: 'Chris Morgan' }, { timeout: 4000 });
    await tick(20);
    expectAbsent(screen.queryByText('Available'));
    expectAbsent(screen.queryByText('Busy'));
  });

  it('shows nothing on the viewer\'s own card and asks for no availability', async () => {
    const { calls } = mountCard({ availability: statusRoute('available'), openUserId: ME.user.id });
    await screen.findByRole('heading', { name: ME.user.displayName }, { timeout: 4000 });
    await tick(20);
    expectAbsent(screen.queryByText('Available'));
    expectAbsent(screen.queryByRole('button', { name: 'View Calendar' }));
    expect(calls.some((c) => c.key.startsWith('GET /v1/calendar/availability/'))).toBe(false);
  });

  it('shows nothing and asks for nothing without calendar access', async () => {
    const { calls } = mountCard({ capabilities: ['contacts'], availability: statusRoute('available') });
    await screen.findByRole('heading', { name: 'Chris Morgan' }, { timeout: 4000 });
    await tick(20);
    expectAbsent(screen.queryByText('Available'));
    expectAbsent(screen.queryByRole('button', { name: 'View Calendar' }));
    expect(calls.some((c) => c.key.startsWith('GET /v1/calendar/availability/'))).toBe(false);
  });
});

describe('ProfileCard View Calendar', () => {
  it('closes the card, points the Calendar at this person, and opens the Calendar', async () => {
    const user = userEvent.setup();
    mountCard({ availability: statusRoute('available') });
    await user.click(await screen.findByRole('button', { name: 'View Calendar' }, { timeout: 4000 }));

    expect(useCalendarUiStore.getState().viewedUserId).toBe(PERSON);
    expect(useProfileCardStore.getState().userId).toBeNull();
    await waitFor(() => expect(screen.getByTestId('active-module').textContent).toBe('calendar'));
  });

  it('is absent without calendar access', async () => {
    mountCard({ capabilities: ['contacts'] });
    await screen.findByRole('heading', { name: 'Chris Morgan' }, { timeout: 4000 });
    expectAbsent(screen.queryByRole('button', { name: 'View Calendar' }));
  });
});
