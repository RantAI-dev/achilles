import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Popover } from '@base-ui/react/popover';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { DemoStore } from '../../../demo/store';
import type { EventResponse } from '../../../api/clients/calendar';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { EventPopoverBody } from '../EventPopoverContent';
import { mapEventResponseToView } from '../calendarMappers';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  dataSourceForUser,
  setupMeetingPageEnvironment,
} from '../../meetings/__tests__/meetingPageHarness';
import MAYA_FIXTURE from '../../../demo/fixtures/users.json';
import { expectAbsent } from '../../../test/expectAbsent';

const MAYA_ID = MAYA_FIXTURE.find((u) => u.email === 'maya@rantai.test')!.id;
const EVENT_END_MS = Date.parse('2036-02-01T10:00:00.000Z');
const EXPIRES_MS = EVENT_END_MS + 30 * 86_400_000;

type Demo = ReturnType<typeof createDemoRuntime>;

beforeEach(setupMeetingPageEnvironment);
afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

async function arrange(demo: Demo, attendeeIds: string[]) {
  demo.fetch.setActingUser(ALEX_ID);
  const eventRes = await demo.fetch('/v1/calendar/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Popover meeting',
      attendeeIds,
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
  demo.fetch.setActingUser(ALEX_ID);
  const getRes = await demo.fetch(`/v1/calendar/events/${event.id}`);
  expect(getRes.status).toBe(200);
  const view = mapEventResponseToView((await getRes.json()) as EventResponse, 'UTC');
  return { eventId: event.id, view };
}

function mountPopover(demo: Demo, userId: string, view: ReturnType<typeof mapEventResponseToView>) {
  demo.fetch.setActingUser(userId);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
          <AchillesProvider dataSource={dataSourceForUser(userId)}>
            <Popover.Root open onOpenChange={() => {}}>
              <Popover.Trigger>Open event</Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner>
                  <Popover.Popup>
                    <EventPopoverBody event={view} roomById={new Map()} onClose={() => {}} onEdit={() => {}} />
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

describe('calendar popover meeting action', () => {
  it('an expired meeting reads View Meeting', async () => {
    const store = new DemoStore();
    store.meetings.nowMs = () => EXPIRES_MS + 1_000;
    const demo = createDemoRuntime(store);
    const { view } = await arrange(demo, [JORDAN_ID]);
    mountPopover(demo, ALEX_ID, view);
    expect(await screen.findByRole('button', { name: 'View Meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Join Meeting' }));
  });

  it('upcoming and grace meetings read Join Meeting', async () => {
    const store = new DemoStore();
    let nowMs = EVENT_END_MS - 3_600_000;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { view } = await arrange(demo, [JORDAN_ID]);
    mountPopover(demo, ALEX_ID, view);
    expect(await screen.findByRole('button', { name: 'Join Meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    cleanup();

    nowMs = EVENT_END_MS + 3_600_000;
    mountPopover(demo, ALEX_ID, view);
    expect(await screen.findByRole('button', { name: 'Join Meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'View Meeting' }));
  });

  it('with no meeting row for this viewer the button reads Join Meeting as today', async () => {
    const store = new DemoStore();
    store.meetings.nowMs = () => EXPIRES_MS + 1_000;
    const demo = createDemoRuntime(store);
    const { view } = await arrange(demo, []);
    mountPopover(demo, MAYA_ID, view);
    expect(await screen.findByRole('button', { name: 'Join Meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'View Meeting' }));
  });
});
