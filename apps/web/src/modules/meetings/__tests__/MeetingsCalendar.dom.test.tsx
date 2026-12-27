import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { MeetingsModule } from '../MeetingsModule';
import { setActiveMeetingId } from '../state/meetingsNav';

const ALEX_ID = usersFixture[0].id;
const AGENDA = workspaceFixture.assets.find(
  (a) => a.id === '5006adc9-ab6f-58c6-9997-b44aacfa4ef0'
)!;

function mount(demo: ReturnType<typeof createDemoRuntime>) {
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
            }}
          >
            {/* New Meeting lives in the list's top row. */}
            <MeetingsSidebarSection />
            <MeetingsModule />
            <Toaster />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

async function post(demo: ReturnType<typeof createDemoRuntime>, path: string, body: unknown): Promise<{ id: string }> {
  demo.fetch.setActingUser(ALEX_ID);
  const res = await demo.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

/** A meeting and its calendar event, both dated `daysAgo` days back, the event carrying an agenda doc. */
async function arrangeOldMeeting(store: DemoStore, demo: ReturnType<typeof createDemoRuntime>, daysAgo: number) {
  const day = addDays(getTodayIso(), -daysAgo);
  const event = await post(demo, '/v1/calendar/events', {
    title: 'Vendor renewal retro',
    startLocal: `${day}T10:00:00`,
    timeZone: 'UTC',
    durationMinutes: 60,
    attendeeIds: [],
    agendaDocId: AGENDA.id,
  });
  demo.fetch.setActingUser(ALEX_ID);
  const conferenceRes = await demo.fetch(`/v1/calendar/events/${event.id}/conference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  expect(conferenceRes.status).toBe(200);
  const withConference = (await conferenceRes.json()) as { conference: { meetingId: string } };
  const meetingId = withConference.conference.meetingId;
  store.meetings.meetings.get(meetingId)!.createdAt = `${day}T09:00:00.000Z`;
  setActiveMeetingId(meetingId);
  return { meetingId, eventId: event.id };
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('MeetingsModule and the calendar', () => {
  it('shows the agenda of a meeting whose calendar event is more than a week old', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    await arrangeOldMeeting(store, demo, 20);
    mount(demo);

    expect(await screen.findByRole('button', { name: new RegExp(`^${AGENDA.title}`) }, { timeout: 4000 })).toBeTruthy();
  });

  it('reads the agenda from the linked calendar event, whatever its date', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    // 20 days stays inside the 30-day grace, so the preview (and its agenda button) still shows;
    // past the limit the stage is the expired view instead.
    const { meetingId, eventId } = await arrangeOldMeeting(store, demo, 20);
    const meeting = store.meetings.meetings.get(meetingId)!;
    meeting.createdAt = new Date().toISOString();
    meeting.calendarEventId = eventId;
    mount(demo);

    expect(await screen.findByRole('button', { name: new RegExp(`^${AGENDA.title}`) }, { timeout: 4000 })).toBeTruthy();
  });

  it('adds one meeting linked to a new calendar event when adding to the calendar', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    mount(demo);

    await screen.findByRole('button', { name: 'Join meeting' }, { timeout: 4000 });
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    await user.type(await screen.findByLabelText('Meeting Title'), 'Weekly product sync');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    expect(screen.getByRole('switch', { name: 'Add to Calendar (Work Week)' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('switch', { name: 'Lobby' }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByRole('heading', { name: 'Weekly product sync' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Host controls' }));
    expect(await screen.findByRole('menuitem', { name: 'Turn off lobby' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expectAbsent(screen.queryByText('Meeting created, calendar event not added'));
  });

  it('says the event was saved without a meeting when meetings are unavailable', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const realFetch = demo.fetch;
    const failingFetch = Object.assign(
      (path: string, init?: RequestInit) =>
        path.includes('/conference')
          ? Promise.resolve(
              new Response(
                JSON.stringify({ error: { code: 'unavailable', message: 'Media plane unavailable.', requestId: 'req-test' } }),
                { status: 503, headers: { 'Content-Type': 'application/json' } }
              )
            )
          : realFetch(path, init),
      realFetch
    );
    mount({ ...demo, fetch: failingFetch as typeof demo.fetch });

    await screen.findByRole('button', { name: 'Join meeting' }, { timeout: 4000 });
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    await user.type(await screen.findByLabelText('Meeting Title'), 'Vendor renewal retro');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(
      await screen.findByText('Event saved without an Achilles Meeting: meetings are not available on this server right now.', undefined, {
        timeout: 4000,
      })
    ).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Vendor renewal retro' }));
  });

  it('says the meeting could not be added when a busy server answers with a short Retry-After', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const realFetch = demo.fetch;
    const failingFetch = Object.assign(
      (path: string, init?: RequestInit) =>
        path.includes('/conference')
          ? Promise.resolve(
              new Response(
                JSON.stringify({
                  error: { code: 'unavailable', message: 'The server is busy. Try again shortly.', requestId: 'req-test' },
                }),
                { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } }
              )
            )
          : realFetch(path, init),
      realFetch
    );
    mount({ ...demo, fetch: failingFetch as typeof demo.fetch });

    await screen.findByRole('button', { name: 'Join meeting' }, { timeout: 4000 });
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    await user.type(await screen.findByLabelText('Meeting Title'), 'Vendor renewal retro');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(
      await screen.findByText('Event saved, but the Achilles Meeting could not be added.', undefined, {
        timeout: 4000,
      })
    ).toBeTruthy();
    expect(
      await screen.findByText('The server is busy. Try again shortly.', undefined, { timeout: 4000 })
    ).toBeTruthy();
    expectAbsent(screen.queryByText('Event saved without an Achilles Meeting: meetings are not available on this server right now.'));
  });

  it('still says meetings are missing when the unavailable answer carries Retry-After 60', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const realFetch = demo.fetch;
    const failingFetch = Object.assign(
      (path: string, init?: RequestInit) =>
        path.includes('/conference')
          ? Promise.resolve(
              new Response(
                JSON.stringify({ error: { code: 'unavailable', message: 'Media plane unavailable.', requestId: 'req-test' } }),
                { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' } }
              )
            )
          : realFetch(path, init),
      realFetch
    );
    mount({ ...demo, fetch: failingFetch as typeof demo.fetch });

    await screen.findByRole('button', { name: 'Join meeting' }, { timeout: 4000 });
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    await user.type(await screen.findByLabelText('Meeting Title'), 'Vendor renewal retro');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(
      await screen.findByText('Event saved without an Achilles Meeting: meetings are not available on this server right now.', undefined, {
        timeout: 4000,
      })
    ).toBeTruthy();
    expectAbsent(screen.queryByText('Event saved, but the Achilles Meeting could not be added.'));
  });

  it('says so when the calendar event is refused, before any meeting is created', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const realFetch = demo.fetch;
    const failingFetch = Object.assign(
      (path: string, init?: RequestInit) =>
        path.startsWith('/v1/calendar/events') && init?.method === 'POST'
          ? Promise.resolve(
              new Response(JSON.stringify({ error: { code: 'internal', message: 'Something went wrong.', requestId: 'req-test' } }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
              })
            )
          : realFetch(path, init),
      realFetch
    );
    mount({ ...demo, fetch: failingFetch as typeof demo.fetch });

    await screen.findByRole('button', { name: 'Join meeting' }, { timeout: 4000 });
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    await user.type(await screen.findByLabelText('Meeting Title'), 'Northstar pilot check-in');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    expect(screen.getByRole('switch', { name: 'Add to Calendar (Work Week)' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByText('Could not add to calendar')).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Northstar pilot check-in' }));
  });
});
