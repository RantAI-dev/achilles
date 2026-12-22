import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { focusManager } from '@tanstack/query-core';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { useMeetingDetail, useMeetingsList } from '../../../api/queries/useMeetings';
import { usePatchEvent } from '../../../api/queries/useCalendar';
import { createDemoRuntime } from '../../../demo';
import { DemoStore } from '../../../demo/store';
import { expectAbsent } from '../../../test/expectAbsent';
import { setActiveMeetingId } from '../state/meetingsNav';
import { useMeetingSession } from '../state/useMeetingSession';
import {
  ALEX_ID,
  JORDAN_ID,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

// A join refused with 409 meeting_ended on a stale page: the hook refreshes first, then decides.
const EVENT_END_MS = Date.parse('2036-02-01T10:00:00.000Z');
const EXPIRES_MS = EVENT_END_MS + 30 * 86_400_000;
const GRACE_NOW = EVENT_END_MS + 3_600_000;

type Demo = ReturnType<typeof createDemoRuntime>;

async function arrangeEvent(store: DemoStore, demo: Demo, title: string) {
  demo.fetch.setActingUser(ALEX_ID);
  const eventRes = await demo.fetch('/v1/calendar/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      attendeeIds: [JORDAN_ID],
      isAllDay: false,
      startLocal: '2036-02-01T09:00:00',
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
  setActiveMeetingId(conference.meetingId);
  return { eventId: event.id, meetingId: conference.meetingId };
}

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

describe('refused join on a stale grace page (full page)', () => {
  it('refreshes to expired and shows the expired view with no Join', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    let nowMs = GRACE_NOW;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { eventId } = await arrangeEvent(store, demo, 'Stale grace page');
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();

    // Time passes on the server while this page sits on its cached grace detail.
    nowMs = EXPIRES_MS + 1_000;
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));

    expect(await screen.findByRole('heading', { name: 'This meeting link has expired' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(screen.queryByText('This meeting has ended'));

    // The event moves forward and the page refreshes on focus: the same page is joinable again.
    const moved = await demo.fetch(`/v1/calendar/events/${eventId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startLocal: '2036-06-01T09:00:00' }),
    });
    expect(moved.status).toBe(200);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'This meeting link has expired' }));
    expectAbsent(screen.queryByText('This meeting has ended'));
  });

  it('a cancelled event shows its own ended reason, never Expired', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    store.meetings.nowMs = () => GRACE_NOW;
    const demo = createDemoRuntime(store);
    const { eventId } = await arrangeEvent(store, demo, 'Cancelled while open');
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();

    demo.fetch.setActingUser(ALEX_ID);
    const cancelRes = await demo.fetch(`/v1/calendar/events/${eventId}`, { method: 'DELETE' });
    expect(cancelRes.status).toBe(204);

    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    // The cancelled meeting's own ended reason shows (header pill and stage label).
    expect((await screen.findAllByText(/Event cancelled/)).length).toBeGreaterThan(0);
    expectAbsent(screen.queryByRole('heading', { name: 'This meeting link has expired' }));
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
  });

  it('when the refresh says the event moved forward, nothing is refused and Join stays', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    let nowMs = GRACE_NOW;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { eventId, meetingId } = await arrangeEvent(store, demo, 'Moved during join');

    // The join is refused, then the event moves forward before the refresh reads it back.
    const realFetch = demo.fetch;
    let moved = false;
    const wrapped = (async (path: string, init?: RequestInit) => {
      const res = await realFetch(path, init);
      const isJoin = path === `/v1/meetings/${meetingId}/join` && init?.method === 'POST';
      if (isJoin && !moved) {
        moved = true;
        realFetch.setActingUser(ALEX_ID);
        await realFetch(`/v1/calendar/events/${eventId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ startLocal: '2036-05-01T09:00:00' }),
        });
      }
      return res;
    }) as Demo['fetch'];
    wrapped.setActingUser = realFetch.setActingUser;
    demo.fetch = wrapped;

    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();
    nowMs = EXPIRES_MS + 1_000;
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));

    // The refreshed detail is upcoming again: the pre-join page with its Join button.
    await waitFor(() => {
      expectAbsent(screen.queryByRole('heading', { name: 'This meeting link has expired' }));
      expect(screen.getByRole('button', { name: 'Join meeting' })).toBeTruthy();
    });
  });

  it('a failed refresh ends the wait at once and still closes the meeting', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    let nowMs = GRACE_NOW;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { meetingId } = await arrangeEvent(store, demo, 'Refresh will fail');

    const realFetch = demo.fetch;
    let joinSeen = false;
    const wrapped = (async (path: string, init?: RequestInit) => {
      if (path === `/v1/meetings/${meetingId}/join` && init?.method === 'POST') joinSeen = true;
      if (joinSeen && path === `/v1/meetings/${meetingId}` && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ error: { code: 'internal_error', message: 'boom', requestId: 'req-1' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return realFetch(path, init);
    }) as Demo['fetch'];
    wrapped.setActingUser = realFetch.setActingUser;
    demo.fetch = wrapped;

    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();
    nowMs = EXPIRES_MS + 1_000;
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));

    expect(await screen.findByRole('heading', { name: 'This meeting link has expired' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(screen.queryByRole('button', { name: 'Joining...' }));
  });
});

// Hook-level probes for the derived refusal and the reopened flow.
function Probe({ meetingId, userId }: { meetingId: string; userId: string }) {
  const { data: detail } = useMeetingDetail(meetingId);
  const state = useMeetingSession(detail, userId);
  return (
    <div>
      <span data-testid="phase">{state.phase}</span>
      <span data-testid="refused">{String(state.joinRefused ?? false)}</span>
      <span data-testid="state">{`${detail?.status ?? 'none'}:${detail?.scheduleState ?? 'none'}`}</span>
      <button type="button" onClick={() => void state.join()}>
        Join now
      </button>
    </div>
  );
}

function mountProbe(demo: Demo, meetingId: string, userId: string) {
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <Probe meetingId={meetingId} userId={userId} />
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { qc, runtime, ...view };
}

describe('joinRefused derivation (hook)', () => {
  it('holds after a refused expired join, clears on a meeting switch, and clears when the event moves', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    let nowMs = EXPIRES_MS + 1_000;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const first = await arrangeEvent(store, demo, 'Refused first');
    const second = await arrangeEvent(store, demo, 'Other meeting');

    const { qc, runtime, rerender } = mountProbe(demo, first.meetingId, ALEX_ID);
    await waitFor(() => {
      expect(screen.getByTestId('state').textContent).toBe('idle:expired');
    });
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('idle');
      expect(screen.getByTestId('refused').textContent).toBe('true');
    });

    // Switching meetings clears the refusal by itself.
    rerender(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <Probe meetingId={second.meetingId} userId={ALEX_ID} />
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId('refused').textContent).toBe('false');
    });
    cleanup();

    // Back on the first meeting, refusing again, then moving the event forward and refreshing
    // the detail ends the refusal with no reload.
    const again = mountProbe(demo, first.meetingId, ALEX_ID);
    await waitFor(() => {
      expect(screen.getByTestId('state').textContent).toBe('idle:expired');
    });
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(() => {
      expect(screen.getByTestId('refused').textContent).toBe('true');
    });

    demo.fetch.setActingUser(ALEX_ID);
    const patchRes = await demo.fetch(`/v1/calendar/events/${first.eventId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startLocal: '2036-06-01T09:00:00' }),
    });
    expect(patchRes.status).toBe(200);
    await again.qc.invalidateQueries({ queryKey: ['meetings'] });

    await waitFor(() => {
      expect(screen.getByTestId('state').textContent).toBe('idle:upcoming');
      expect(screen.getByTestId('refused').textContent).toBe('false');
    });
    void nowMs;
  });

  it('the auto-join after lobby admission is refused at once and never sent twice', async () => {
    const user = userEvent.setup();
    const store = new DemoStore();
    let nowMs = GRACE_NOW;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { meetingId } = await arrangeEvent(store, demo, 'Admitted after expiry');
    const meeting = store.meetings.meetings.get(meetingId)!;
    meeting.isLobbyEnabled = true;
    const jordanSeat = meeting.participants.find((p) => p.userId === JORDAN_ID)!;
    jordanSeat.admissionState = 'waiting';

    const realFetch = demo.fetch;
    let joins = 0;
    const wrapped = (async (path: string, init?: RequestInit) => {
      if (path === `/v1/meetings/${meetingId}/join` && init?.method === 'POST') joins += 1;
      return realFetch(path, init);
    }) as Demo['fetch'];
    wrapped.setActingUser = realFetch.setActingUser;
    demo.fetch = wrapped;
    demo.fetch.setActingUser(JORDAN_ID);

    const probe = mountProbe(demo, meetingId, JORDAN_ID);
    await waitFor(() => {
      expect(screen.getByTestId('state').textContent).toBe('idle:grace');
    });

    // Setup only: one manual join parks Jordan in the waiting phase (409 meeting_not_admitted).
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(() => {
      expect(screen.getByTestId('phase').textContent).toBe('waiting');
    });
    const joinsAtWaiting = joins;
    expect(joinsAtWaiting).toBe(1);

    // The host admits Jordan on the server, and the 30 days run out before Jordan's page
    // refreshes. The invalidation is the poll tick: no Join button is clicked again.
    jordanSeat.admissionState = 'admitted';
    nowMs = EXPIRES_MS + 1_000;
    await probe.qc.invalidateQueries({ queryKey: ['meetings'] });

    await waitFor(() => {
      expect(screen.getByTestId('state').textContent).toBe('idle:expired');
      expect(screen.getByTestId('refused').textContent).toBe('true');
      expect(screen.getByTestId('phase').textContent).toBe('idle');
    });

    // The waiting effect sent exactly one join for the admission, and the refusal ends it:
    // no second automatic join follows.
    expect(joins).toBe(joinsAtWaiting + 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(joins).toBe(joinsAtWaiting + 1);
    expect(screen.getByTestId('phase').textContent).toBe('idle');
  });

  it('a successful event patch through usePatchEvent refreshes the meetings list', async () => {
    const store = new DemoStore();
    store.meetings.nowMs = () => EXPIRES_MS + 1_000;
    const demo = createDemoRuntime(store);
    const { eventId, meetingId } = await arrangeEvent(store, demo, 'Patch reopens');

    function PatchProbe() {
      const { data: meetings } = useMeetingsList();
      const patch = usePatchEvent();
      const row = meetings?.find((m) => m.id === meetingId);
      return (
        <div>
          <span data-testid="schedule">{row?.scheduleState ?? 'missing'}</span>
          <button
            type="button"
            onClick={() =>
              void patch.mutateAsync({ id: eventId, body: { startLocal: '2036-07-01T09:00:00' } })
            }
          >
            Move event
          </button>
        </div>
      );
    }

    const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <PatchProbe />
        </RuntimeProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('schedule').textContent).toBe('expired');
    });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Move event' }));
    await waitFor(() => {
      expect(screen.getByTestId('schedule').textContent).toBe('upcoming');
    });
  });
});
