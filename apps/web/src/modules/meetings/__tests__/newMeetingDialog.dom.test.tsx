import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { NewMeetingDialog } from '../NewMeetingDialog';

const ALEX_ID = usersFixture[0].id;

/** Mounts the dialog alone on the demo door, with a gate that holds the calendar event POST. */
function mount(opts?: { conferenceWithoutLink?: boolean }) {
  const demo = createDemoRuntime();
  demo.fetch.setActingUser(ALEX_ID);
  let eventPosts = 0;
  const eventBodies: unknown[] = [];
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if (path === '/v1/calendar/events' && (init?.method ?? 'GET') === 'POST') {
        eventPosts += 1;
        eventBodies.push(JSON.parse(String(init?.body ?? '{}')));
        await gate;
      }
      if (
        opts?.conferenceWithoutLink &&
        (init?.method ?? 'GET') === 'POST' &&
        path.startsWith('/v1/calendar/events/') &&
        path.endsWith('/conference')
      ) {
        const resp = await original(path, init);
        const body = (await resp.json()) as Record<string, unknown>;
        delete body.conference;
        return Response.json(body);
      }
      return original(path, init);
    },
    original,
  ) as typeof original;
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
            <NewMeetingDialog open onOpenChange={() => {}} />
          </AchillesProvider>
          <Toaster />
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { eventCount: () => eventPosts, eventBodies, release: () => release?.() };
}

afterEach(async () => {
  cleanup();
  setSystemTime();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('NewMeetingDialog hybrid doors', () => {
  it('creates the meeting and an unlinked event when meetings and calendar.rsvp are on different doors', async () => {
    const demo = createDemoRuntime();
    demo.fetch.setActingUser(ALEX_ID);
    let meetingPosts = 0;
    const demoOriginal = demo.fetch;
    demo.fetch = Object.assign(
      async (path: string, init?: RequestInit) => {
        if (path === '/v1/meetings' && (init?.method ?? 'GET') === 'POST') meetingPosts += 1;
        return demoOriginal(path, init);
      },
      demoOriginal,
    ) as typeof demoOriginal;
    const calls: { method: string; path: string; body: unknown }[] = [];
    const ME = {
      user: { id: ALEX_ID, email: 'alex@rantai.test', displayName: 'Alex' },
      organization: { id: 'org-1', name: 'RantAI', role: 'owner' },
      capabilities: ['calendar', 'calendar.rsvp', 'calendar.settings', 'calendar.events'],
    };
    const serverFetch = async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: input, body });
      if (method === 'GET' && input === '/v1/auth/me') return Response.json(ME);
      if (method === 'GET' && input.startsWith('/v1/calendar/settings')) return Response.json({ defaultTimeZone: 'UTC', weekStartsOn: 'monday', workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }, updatedAt: '2026-12-01T00:00:00.000Z' });
      if (method === 'POST' && input === '/v1/calendar/events') return Response.json({ ...(body as object), id: 'event-1' }, { status: 201 });
      if (method === 'POST' && input.endsWith('/conference')) return new Response(JSON.stringify({ error: { code: 'unavailable', message: 'm', requestId: 'r1' } }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      return Response.json({ data: [], nextCursor: null });
    };
    const runtime = createAppRuntime(
      { mode: 'api', hybrid: true, apiBaseUrl: '', wsBaseUrl: '' },
      demo,
      { fetch: serverFetch, migrated: ['calendar', 'calendar.settings', 'calendar.events', 'calendar.rsvp', 'meetings', 'meetings.host'] },
    );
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
              <NewMeetingDialog open onOpenChange={() => {}} />
            </AchillesProvider>
          </SessionGate>
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Meeting Title'), 'Weekly product sync');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    const submit = screen.getByRole('button', { name: 'Create Meeting' });
    await user.click(submit);

    await waitFor(() => expect(meetingPosts).toBe(1));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/calendar/events')).toBe(true));
    expect(calls.some((c) => c.path.endsWith('/conference'))).toBe(false);
    const eventBody = calls.find((c) => c.path === '/v1/calendar/events')?.body as Record<string, unknown>;
    expect(eventBody).not.toHaveProperty('conference');
  });
});

describe('NewMeetingDialog conference answer without a link', () => {
  it('shows the generic text, never the raw missing-link error', async () => {
    const user = userEvent.setup();
    const { eventCount, release } = mount({ conferenceWithoutLink: true });

    await user.type(await screen.findByLabelText('Meeting Title'), 'Weekly product sync');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expect(eventCount()).toBe(1));
    release();

    expect(
      await screen.findByText('Event saved, but the Achilles Meeting could not be added.')
    ).toBeTruthy();
    expect(screen.getByText('Something went wrong. Try again.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Missing conference meetingId');
  });
});

describe('NewMeetingDialog submit guard', () => {
  it('double-clicking Create Meeting with Add to calendar creates one event', async () => {
    const user = userEvent.setup();
    const { eventCount, release } = mount();

    await user.type(await screen.findByLabelText('Meeting Title'), 'Weekly product sync');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    const submit = screen.getByRole('button', { name: 'Create Meeting' });
    await user.click(submit);
    await waitFor(() => expect(eventCount()).toBe(1));
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    await user.click(submit);
    release();

    await waitFor(() => expect(eventCount()).toBe(1));
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('NewMeetingDialog today in the calendar zone', () => {
  it('presets the scheduled date on the calendar zone day, not the computer day', async () => {
    // 2026-12-12T01:30Z is Saturday in UTC and Jakarta, still Friday 17:30 in Los Angeles.
    setSystemTime(new Date('2026-12-12T01:30:00.000Z'));
    const user = userEvent.setup();
    mount();
    await screen.findByLabelText('Meeting Title');
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));

    expect(screen.getByLabelText('Meeting date').textContent).toContain('Dec 11');
  });

  it('keeps the typed title when the day rolls over while the dialog is open', async () => {
    setSystemTime(new Date('2026-12-12T23:59:30.000Z'));
    const user = userEvent.setup();
    mount();
    const title = await screen.findByLabelText('Meeting Title');
    // The provider pins its persisted zone while mounting, so the zone is set after it settles.
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));

    await user.type(title, 'Typed title');
    // Midnight passes in the pinned zone; the next keystroke re-renders the dialog with its new
    // zone today.
    setSystemTime(new Date('2026-12-13T00:00:30.000Z'));
    await user.type(title, 'x');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect((screen.getByLabelText('Meeting Title') as HTMLInputElement).value).toBe('Typed titlex');
  });

  it('books an instant meeting on the day at submit, after midnight has passed', async () => {
    setSystemTime(new Date('2026-12-12T23:59:30.000Z'));
    const user = userEvent.setup();
    const { eventBodies, release } = mount();
    await screen.findByLabelText('Meeting Title');
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
    await user.type(screen.getByLabelText('Meeting Title'), 'Midnight instant');
    await user.click(screen.getByLabelText('Add to Calendar (Work Week)'));

    // Midnight passes after the last render; the submit reads the clock itself.
    setSystemTime(new Date('2026-12-13T00:00:30.000Z'));
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));
    await waitFor(() => expect(eventBodies.length).toBe(1));
    release();

    const startLocal = (eventBodies[0] as { startLocal: string }).startLocal;
    expect(startLocal.startsWith('2026-12-13')).toBe(true);
  });
});
