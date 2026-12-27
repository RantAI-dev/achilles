// The agenda of a series meeting for a person invited to one occurrence only: the linked master
// is not visible to them, so the lookup falls back to the event list in a window around today
// of at most 93 days (the server's limit), however old the series is.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import workspaceFixture from '../../../demo/fixtures/workspace.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { DemoStore } from '../../../demo/store';
import { addDays, getTodayIso } from '../../../lib/schedule';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { MeetingsModule } from '../MeetingsModule';
import { agendaWindowFor } from '../state/meetingAgenda';
import { setActiveMeetingId } from '../state/meetingsNav';

const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;
const JORDAN_ID = usersFixture.find((u) => u.email === 'jordan@rantai.test')!.id;
const MAYA_ID = usersFixture.find((u) => u.email === 'maya@rantai.test')!.id;
// Maya's own deck: asset visibility passes on ownership, so only the agenda lookup can fail.
const AGENDA = workspaceFixture.assets.find((a) => a.ownerId === MAYA_ID)!;

function mount(demo: ReturnType<typeof createDemoRuntime>, userId: string) {
  demo.fetch.setActingUser(userId);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${userId}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: userId }),
            }}
          >
            <MeetingsModule />
            <Toaster />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

async function postAs(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  path: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  demo.fetch.setActingUser(userId);
  const res = await demo.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as Record<string, unknown>;
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('meeting agenda fallback', () => {
  it('the window stays inside the 93-day limit and starts at the creation day of an unlinked meeting', () => {
    const days = (w: { fromAt: string; toAt: string }) => (Date.parse(w.toAt) - Date.parse(w.fromAt)) / 86_400_000;
    const aroundToday = agendaWindowFor(undefined, '2027-01-15', 'UTC');
    expect([aroundToday.fromAt.slice(0, 10), days(aroundToday)]).toEqual(['2026-11-30', 92]);
    const unlinked = agendaWindowFor('2026-06-01T08:00:00.000Z', '2027-01-15', 'UTC');
    expect([unlinked.fromAt.slice(0, 10), days(unlinked)]).toEqual(['2026-05-25', 92]);
  });

  it('finds the agenda through the one visible occurrence of a 200-day-old series', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const startDay = addDays(getTodayIso(), -200);
    const master = await postAs(demo, ALEX_ID, '/v1/calendar/events', {
      title: 'Vendor renewal series',
      attendeeIds: [JORDAN_ID],
      agendaDocId: AGENDA.id,
      isAllDay: false,
      startLocal: `${startDay}T09:00:00`,
      timeZone: 'UTC',
      durationMinutes: 60,
      rrule: 'FREQ=DAILY;COUNT=230',
    });
    const masterId = master.id as string;
    const linked = await postAs(demo, ALEX_ID, `/v1/calendar/events/${masterId}/conference`, {});
    const meetingId = (linked.conference as unknown as { meetingId: string }).meetingId;
    const todayKey = `${getTodayIso()}T09:00:00.000Z`;
    demo.fetch.setActingUser(ALEX_ID);
    const patched = await demo.fetch(`/v1/calendar/events/${masterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ editScope: 'this', instanceStart: todayKey, attendeeIds: [JORDAN_ID, MAYA_ID] }),
    });
    expect(patched.status).toBe(200);
    store.meetings.meetings.get(meetingId)!.createdAt = `${startDay}T08:00:00.000Z`;

    // The linked master itself is not visible to Maya: only today's occurrence invites her.
    demo.fetch.setActingUser(MAYA_ID);
    const masterAsMaya = await demo.fetch(`/v1/calendar/events/${masterId}`);
    expect(masterAsMaya.status).toBe(404);

    setActiveMeetingId(meetingId);
    mount(demo, MAYA_ID);
    expect(await screen.findByRole('button', { name: new RegExp(`^${AGENDA.title}`) }, { timeout: 4000 })).toBeTruthy();
  });
});
