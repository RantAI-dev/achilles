import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { FakeSocket, createFakeBrowserWs } from '../../../api/__tests__/fakeSocket';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { DemoStore } from '../../../demo/store';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingRosterSync } from '../../meetings/state/MeetingRosterSync';
import { HomeModule } from '../HomeModule';

const ALEX_ID = usersFixture[0].id;
const LIVE_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d99';
const SECOND_LIVE_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d98';
const T_SEED = '2026-12-09T09:00:00.000Z';
const T_FIRST_LIVE = '2026-12-09T10:00:00.000Z';
const T_SECOND_LIVE = '2026-12-09T11:00:00.000Z';

function meetingResponse(id: string, title: string, status: MeetingResponse['status'], at: string): MeetingResponse {
  return {
    id,
    kind: 'instant',
    status,
    title,
    hostId: ALEX_ID,
    calendarEventId: null,
    conversationId: null,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: status === 'live' ? at : null,
    endedAt: null,
    endReason: null,
    createdAt: at,
    updatedAt: at,
  };
}

function liveInstantMeeting(id: string = LIVE_MEETING_ID, title = 'Live-only sync'): MeetingResponse {
  return meetingResponse(id, title, 'live', new Date().toISOString());
}

async function expectHeaderCountsLiveMeeting(count = 1) {
  const label = count === 1 ? '1 meeting today' : `${count} meetings today`;
  expect(await screen.findByRole('button', { name: new RegExp(label) }, { timeout: 4000 })).toBeTruthy();
  expectAbsent(screen.queryByText('No meetings today'));
}

/** Door 2: the Rust server door, scripted at the fetch layer. Nothing is scheduled today. */
function mountApiDoor(meetings: MeetingResponse[] = [liveInstantMeeting()]) {
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    if (key === 'GET /v1/notifications?limit=30&unreadOnly=false') return Response.json({ data: [], nextCursor: null });
    if (key === 'GET /v1/notifications/unread-count') return Response.json({ unreadCount: 0 });
    if (key === 'GET /v1/notification-settings') return Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false });
    if (key.startsWith('GET /v1/meetings')) return Response.json({ data: meetings, nextCursor: null });
    if (key.startsWith('GET /v1/calendar/events')) return Response.json({ data: [], nextCursor: null });
    return envelope(404, 'not_found');
  };
  const migrated = ['notifications', 'home', 'calendar', 'meetings'];
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  runtime.setCapabilities(migrated);
  return render(
    <AccessProvider config={API_ONLY} capabilities={migrated} migrated={migrated}>
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
}

/** Door 1: the in-browser demo transport, with seeded meetings flipped live and no events today. */
function mountDemoDoor(liveTitles: string[] = ['Live-only sync']) {
  const store = new DemoStore();
  store.calendar.events.clear();
  const seeded = [...store.meetings.meetings.values()];
  for (const [index, title] of liveTitles.entries()) {
    const meeting = seeded[index];
    meeting.status = 'live';
    meeting.title = title;
    meeting.startedAtMs = Date.now();
    meeting.emptySinceMs = null;
    meeting.updatedAt = new Date().toISOString();
  }
  const demo = createDemoRuntime(store);
  demo.fetch.setActingUser(ALEX_ID);
  const config = { mode: 'demo' as const, hybrid: false, apiBaseUrl: '', wsBaseUrl: '' };
  const runtime = createAppRuntime(config, demo);
  return render(
    <AccessProvider config={config} capabilities={[]} migrated={[]}>
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(10);
});

describe('Home header meeting count with a live meeting and none scheduled', () => {
  it('counts the live meeting on the api door instead of saying "No meetings today"', async () => {
    mountApiDoor();
    await expectHeaderCountsLiveMeeting();
  });

  it('counts the live meeting on the demo door instead of saying "No meetings today"', async () => {
    mountDemoDoor();
    await expectHeaderCountsLiveMeeting();
  });

  it('counts both live meetings on the api door and shows each in the live widget', async () => {
    mountApiDoor([
      liveInstantMeeting(LIVE_MEETING_ID, 'First live sync'),
      liveInstantMeeting(SECOND_LIVE_MEETING_ID, 'Second live sync'),
    ]);
    await expectHeaderCountsLiveMeeting(2);
    expect(await screen.findByRole('heading', { name: 'First live sync' })).toBeTruthy();
    expect(await screen.findByText('Second live sync')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join Second live sync meeting' })).toBeTruthy();
  });

  it('counts both live meetings on the demo door', async () => {
    mountDemoDoor(['First live sync', 'Second live sync']);
    await expectHeaderCountsLiveMeeting(2);
    expect(await screen.findByText('Second live sync')).toBeTruthy();
  });
});

/**
 * Door 2 after mount: Home and `MeetingRosterSync` (mounted by the shell beside Home in the real
 * app) share the runtime socket. The scripted server flips its row when the test sends the frame,
 * so the patch and the refetch that follows it both see the meeting live.
 */
async function mountApiDoorLiveUpdate() {
  const fake = createFakeBrowserWs();
  let server = [
    meetingResponse(LIVE_MEETING_ID, 'First live sync', 'idle', T_SEED),
    meetingResponse(SECOND_LIVE_MEETING_ID, 'Second live sync', 'idle', T_SEED),
  ];
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    if (key === 'POST /v1/ws-ticket') return Response.json({ ticket: 't1' });
    if (key === 'GET /v1/notifications?limit=30&unreadOnly=false') return Response.json({ data: [], nextCursor: null });
    if (key === 'GET /v1/notifications/unread-count') return Response.json({ unreadCount: 0 });
    if (key === 'GET /v1/notification-settings') return Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false });
    if (key.startsWith('GET /v1/meetings')) return Response.json({ data: server, nextCursor: null });
    if (key.startsWith('GET /v1/calendar/events')) return Response.json({ data: [], nextCursor: null });
    return envelope(404, 'not_found');
  };
  const migrated = ['notifications', 'home', 'calendar', 'meetings'];
  // The runtime's browser socket class is read from the global at creation, so stub it first.
  const realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  let runtime: ReturnType<typeof createAppRuntime>;
  try {
    runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  } finally {
    globalThis.WebSocket = realWebSocket;
  }
  runtime.setCapabilities(migrated);
  render(
    <AccessProvider config={API_ONLY} capabilities={migrated} migrated={migrated}>
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <MeetingRosterSync />
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
  runtime.ws.connect();
  await tick(20);
  const socket = fake.socket();
  socket.open();
  await tick(20);
  return {
    runtime,
    goLive(id: string, at: string, eventId: string) {
      server = server.map((m) => (m.id === id ? { ...m, status: 'live' as const, startedAt: at, updatedAt: at } : m));
      act(() => {
        socket.receive({
          type: 'event',
          event: {
            id: eventId,
            type: 'meeting.status_changed',
            occurredAt: at,
            tenantId: 'org-1',
            data: { meetingId: id, status: 'live', startedAt: at, endedAt: null, endReason: null, updatedAt: at },
          },
        });
      });
    },
  };
}

/**
 * Door 1 after mount: joining a seeded meeting through the demo transport flips it live and
 * publishes `meeting.status_changed` on the demo socket, as a real start would.
 */
async function mountDemoDoorLiveUpdate() {
  const store = new DemoStore();
  store.calendar.events.clear();
  const seeded = [...store.meetings.meetings.values()];
  const demo = createDemoRuntime(store);
  demo.fetch.setActingUser(ALEX_ID);
  const config = { mode: 'demo' as const, hybrid: false, apiBaseUrl: '', wsBaseUrl: '' };
  const runtime = createAppRuntime(config, demo);
  render(
    <AccessProvider config={config} capabilities={[]} migrated={[]}>
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <MeetingRosterSync />
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
  runtime.ws.connect();
  await waitFor(() => expect(runtime.ws.state()).toBe('open'));
  await tick(20);
  return {
    runtime,
    async goLive(index: number) {
      const res = await demo.fetch(`/v1/meetings/${seeded[index].id}/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
    },
  };
}

describe('Home updates when a meeting goes live after mount', () => {
  it('api door: a meeting.status_changed frame after mount moves the header count', async () => {
    const mounted = await mountApiDoorLiveUpdate();
    try {
      expect(await screen.findByRole('button', { name: /No meetings today/ }, { timeout: 4000 })).toBeTruthy();
      mounted.goLive(LIVE_MEETING_ID, T_FIRST_LIVE, 'ev-first-live');
      await expectHeaderCountsLiveMeeting(1);
      mounted.goLive(SECOND_LIVE_MEETING_ID, T_SECOND_LIVE, 'ev-second-live');
      await expectHeaderCountsLiveMeeting(2);
    } finally {
      mounted.runtime.ws.disconnect();
    }
  });

  it('demo door: joining a meeting after mount moves the header count', async () => {
    const mounted = await mountDemoDoorLiveUpdate();
    try {
      expect(await screen.findByRole('button', { name: /No meetings today/ }, { timeout: 4000 })).toBeTruthy();
      await mounted.goLive(0);
      await expectHeaderCountsLiveMeeting(1);
      await mounted.goLive(1);
      await expectHeaderCountsLiveMeeting(2);
    } finally {
      mounted.runtime.ws.disconnect();
    }
  });
});
