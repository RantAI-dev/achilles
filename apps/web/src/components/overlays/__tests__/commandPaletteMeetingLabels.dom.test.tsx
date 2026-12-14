// The command palette's Meetings group labels each meeting from the server's scheduleState:
// Past inside the 30-day grace, Expired after it, and Live for a meeting still running past it.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { DemoStore } from '../../../demo/store';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { resetAllStores } from '../../../store/resetRegistry';
import { TooltipProvider } from '../../ui/tooltip';
import { CommandPalette } from '../CommandPalette';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;

// Both old events ended 2036-02-01T10:00Z; the final clock is past their 30-day grace.
const OLD_END_MS = Date.parse('2036-02-01T10:00:00.000Z');
const FINAL_NOW_MS = Date.parse('2036-04-15T11:00:00.000Z');

type Demo = ReturnType<typeof createDemoRuntime>;

async function arrangeMeeting(demo: Demo, title: string, startLocal: string): Promise<string> {
  demo.fetch.setActingUser(ALEX_ID);
  const eventRes = await demo.fetch('/v1/calendar/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      attendeeIds: [JORDAN_ID],
      isAllDay: false,
      startLocal,
      timeZone: 'UTC',
      durationMinutes: 60,
    }),
  });
  expect(eventRes.status).toBe(201);
  const event = (await eventRes.json()) as { id: string };
  demo.fetch.setActingUser(ALEX_ID);
  const confRes = await demo.fetch(`/v1/calendar/events/${event.id}/conference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  expect(confRes.status).toBe(200);
  const { conference } = (await confRes.json()) as { conference: { meetingId: string } };
  return conference.meetingId;
}

function OpenSearch() {
  const { setSearchOpen } = useAchilles();
  useEffect(() => {
    setSearchOpen(true);
  }, [setSearchOpen]);
  return <CommandPalette />;
}

function mount(demo: Demo) {
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]} migrated={[]}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <OpenSearch />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

async function expectPaletteLabel(title: string, label: string): Promise<void> {
  const titleEl = await screen.findByText(title);
  const item = titleEl.closest('[role="option"]');
  expect(item).toBeTruthy();
  expect(within(item as HTMLElement).getByText(label)).toBeTruthy();
}

beforeEach(() => {
  useCalendarUiStore.setState({
    selectedDate: '',
    viewMode: 'week',
    primaryTimezone: 'PST (GMT-8)',
    secondaryTimezone: 'none',
  });
});

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('the command palette meeting labels', () => {
  it('shows Past for a grace meeting, Expired for an expired one, and Live for a live one past the limit', async () => {
    const store = new DemoStore();
    let nowMs = OLD_END_MS + 3_600_000;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);

    await arrangeMeeting(demo, 'Expired palette meeting', '2036-02-01T09:00:00');
    const liveMeetingId = await arrangeMeeting(demo, 'Live palette meeting', '2036-02-01T09:00:00');
    // Alex joins the live one while it is still inside grace; it stays live past the limit.
    demo.fetch.setActingUser(ALEX_ID);
    const joinRes = await demo.fetch(`/v1/meetings/${liveMeetingId}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(joinRes.status).toBe(200);

    // Ends one hour before the final clock: inside grace when the palette reads it.
    await arrangeMeeting(demo, 'Grace palette meeting', '2036-04-15T09:00:00');

    nowMs = FINAL_NOW_MS;
    mount(demo);

    await expectPaletteLabel('Grace palette meeting', 'Past');
    await expectPaletteLabel('Expired palette meeting', 'Expired');
    await expectPaletteLabel('Live palette meeting', 'Live');
  });
});
