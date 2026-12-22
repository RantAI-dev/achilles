// The demo persona switch (Door 1): acting as Chris, Alex's event is an invitation, not Alex's own.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { CalendarModule } from '../CalendarModule';

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
const CHRIS = usersFixture.find((u) => u.email === 'chris@rantai.test')!;

let switchTo: ((userId: string) => void) | null = null;

function SwitchProbe() {
  const { switchCurrentUser } = useAchilles();
  switchTo = switchCurrentUser;
  return null;
}

beforeEach(() => {
  resetAllStores();
  switchTo = null;
  useCalendarUiStore.setState({
    selectedDate: '2027-01-04',
    viewMode: 'week',
    primaryTimezone: 'UTC (GMT+0)',
    secondaryTimezone: 'none',
    layers: { personal: true, team: true, rooms: true },
    showNonWorkingDays: false,
    createEventModalOpen: false,
    createEventPrefill: null,
    focusEvent: null,
    viewedUserId: null,
  });
});

afterEach(async () => {
  cleanup();
  await tick(10);
});

describe('persona switch viewer', () => {
  it('as Chris, Alex’s event shows the Going? bar and no Edit or Cancel Event', async () => {
    const demo = createDemoRuntime();
    demo.fetch.setActingUser(ALEX.id);
    const created = await demo.fetch('/v1/calendar/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Weekly product sync',
        startLocal: '2027-01-04T10:00:00',
        timeZone: 'UTC',
        durationMinutes: 60,
        attendeeIds: [CHRIS.id],
      }),
    });
    expect(created.status).toBe(201);

    const runtime = createAppRuntime(
      { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
      demo
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <CalendarModule />
              <SwitchProbe />
            </TooltipProvider>
          </AchillesProvider>
        </SessionGate>
      </QueryClientProvider>
    );

    // The provider resets the calendar store on mount; move back to the event's week.
    act(() => useCalendarUiStore.setState({ selectedDate: '2027-01-04' }));

    const user = userEvent.setup();
    // Alex sees his own event as organizer first.
    await user.click(await screen.findByText('Weekly product sync'));
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy();

    // Switch the persona to the invited Chris (the demo persona switch).
    expect(switchTo).not.toBeNull();
    act(() => switchTo!(CHRIS.id));
    act(() => useCalendarUiStore.setState({ selectedDate: '2027-01-04' }));

    // The switch closes the popover opened as Alex; one click opens it for Chris.
    await user.click(await screen.findByRole('button', { name: /Weekly product sync/ }));
    expect(await screen.findByText('Going?', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Maybe' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
    expectAbsent(screen.queryByRole('button', { name: 'Cancel Event' }));
  }, 20_000);
});
