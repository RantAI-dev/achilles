import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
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
import { HomeModule } from '../HomeModule';

const ALEX_ID = usersFixture[0].id;
const LIVE_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d99';

function liveInstantMeeting(): MeetingResponse {
  const now = new Date().toISOString();
  return {
    id: LIVE_MEETING_ID,
    kind: 'instant',
    status: 'live',
    title: 'Live-only sync',
    hostId: ALEX_ID,
    calendarEventId: null,
    conversationId: null,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: now,
    endedAt: null,
    endReason: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function expectHeaderCountsLiveMeeting() {
  expect(await screen.findByRole('button', { name: /1 meeting today/ }, { timeout: 4000 })).toBeTruthy();
  expect(screen.queryByText('No meetings today')).toBeNull();
}

/** Door 2: the Rust server door, scripted at the fetch layer. Nothing is scheduled today. */
function mountApiDoor() {
  const live = liveInstantMeeting();
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    if (key === 'GET /v1/notifications?limit=30&unreadOnly=false') return Response.json({ data: [], nextCursor: null });
    if (key === 'GET /v1/notifications/unread-count') return Response.json({ unreadCount: 0 });
    if (key === 'GET /v1/notification-settings') return Response.json({ isDndEnabled: false, dndEndsAt: null, isDndActive: false });
    if (key.startsWith('GET /v1/meetings')) return Response.json({ data: [live], nextCursor: null });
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

/** Door 1: the in-browser demo transport, with one seeded meeting flipped live and no events today. */
function mountDemoDoor() {
  const store = new DemoStore();
  store.calendar.events.clear();
  const seeded = [...store.meetings.meetings.values()][0];
  seeded.status = 'live';
  seeded.startedAtMs = Date.now();
  seeded.emptySinceMs = null;
  seeded.updatedAt = new Date().toISOString();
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
});
