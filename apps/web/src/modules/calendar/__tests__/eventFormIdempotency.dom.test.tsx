// The event form's create carries one Idempotency-Key per opening: a retry after a lost reply
// sends the same key and replays the committed event; the key survives background rooms/teams
// updates, retires on success, and a body edited after the lost reply surfaces the server's
// 409 message instead of a guess. The demo door behind the form does the replaying for real.
import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoomResponse } from '../../../api/clients/calendar';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { DemoStore } from '../../../demo/store';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { EventFormModal } from '../EventFormModal';

const ALEX_ID = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;

interface Post {
  key: string | null;
  body: Record<string, unknown>;
}

let setRoomsOuter: (rooms: RoomResponse[]) => void = () => {};

function Harness() {
  const [open, setOpen] = useState(true);
  const [rooms, setRooms] = useState<RoomResponse[]>([]);
  setRoomsOuter = setRooms;
  return (
    <>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>
          Open form
        </button>
      )}
      <EventFormModal
        open={open}
        onOpenChange={setOpen}
        editingEvent={null}
        prefill={null}
        selectedDate="2026-12-15"
        ianaTimeZone="UTC"
        calSettings={{ workingDays: [1, 2, 3, 4, 5], workStartHour: 9, workEndHour: 18, weekStartsOn: 1, holidays: [] }}
        holidayByDate={new Map()}
        rooms={rooms}
        callerTeams={[]}
        isGuest={false}
        onSaved={() => {}}
      />
    </>
  );
}

function mount() {
  const store = new DemoStore();
  const demo = createDemoRuntime(store);
  demo.fetch.setActingUser(ALEX_ID);
  const posts: Post[] = [];
  let loseNext = false;
  let failNext503 = false;
  let availabilityGate: Promise<void> | null = null;
  let releaseAvailability: (() => void) | null = null;
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if (path === '/v1/calendar/rooms/availability' && (init?.method ?? 'GET') === 'POST' && availabilityGate) {
        await availabilityGate;
      }
      if (path === '/v1/calendar/events' && (init?.method ?? 'GET') === 'POST') {
        posts.push({
          key: new Headers(init?.headers).get('idempotency-key'),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        if (failNext503) {
          failNext503 = false;
          await original(path, init);
          return new Response(
            JSON.stringify({
              error: { code: 'unavailable', message: 'The service is temporarily unavailable. Try again later.', requestId: 'test-503' },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (loseNext) {
          loseNext = false;
          await original(path, init);
          throw new TypeError('network lost');
        }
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
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
            }}
          >
            <Harness />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return {
    store,
    posts,
    loseNextReply: () => {
      loseNext = true;
    },
    failNextPostWith503: () => {
      failNext503 = true;
    },
    holdNextAvailability: () => {
      availabilityGate = new Promise<void>((resolve) => {
        releaseAvailability = resolve;
      });
    },
    releaseHeldAvailability: () => {
      releaseAvailability?.();
      availabilityGate = null;
      releaseAvailability = null;
    },
    eventsTitled: (title: string) => [...store.calendar.events.values()].filter((e) => e.title === title),
  };
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

async function fillAndSave(user: ReturnType<typeof userEvent.setup>, title: string): Promise<void> {
  const input = await screen.findByLabelText('Title');
  await user.clear(input);
  await user.type(input, title);
  await user.click(screen.getByRole('button', { name: 'Save' }));
}

describe('EventFormModal create idempotency', () => {
  it('a retry after a lost reply sends the same key, replays one event, and the next opening mints a fresh key', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    loseNextReply();
    await fillAndSave(user, 'Lost reply sync');
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Title')));

    expect(posts).toHaveLength(2);
    expect(posts[0].key).not.toBeNull();
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Lost reply sync')).toHaveLength(1);

    await user.click(await screen.findByRole('button', { name: 'Open form' }));
    await fillAndSave(user, 'Second sync');
    await waitFor(() => expectAbsent(screen.queryByLabelText('Title')));

    expect(posts).toHaveLength(3);
    expect(posts[2].key).not.toBe(posts[0].key);
    expect(eventsTitled('Second sync')).toHaveLength(1);
  });

  it('editing the title after a lost reply surfaces the server 409 message', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    loseNextReply();
    await fillAndSave(user, 'Original title');
    await screen.findByRole('alert');

    await fillAndSave(user, 'Edited title');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Idempotency-Key was already used for a different request.');
    expect(alert.textContent).not.toContain('cancelled or its room was archived');
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Edited title')).toHaveLength(0);
    expect(eventsTitled('Original title')).toHaveLength(1);
  });

  it('a rooms update while the form is open does not rotate the key', async () => {
    const user = userEvent.setup();
    const { posts, loseNextReply, eventsTitled } = mount();
    loseNextReply();
    await fillAndSave(user, 'Rooms refresh sync');
    await screen.findByRole('alert');

    const room = {
      id: '0193b2c4-0000-7000-8000-000000000201',
      name: 'Boardroom',
      capacity: 8,
      floor: '3F',
      equipment: [],
      color: 'amber',
      isApprovalRequired: false,
      notes: '',
      archivedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } as RoomResponse;
    act(() => setRoomsOuter([room]));

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Title')));

    expect(posts).toHaveLength(2);
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Rooms refresh sync')).toHaveLength(1);
  });

  it.each(['a 503', 'a lost reply'])('a delayed availability conflict with the booking %s committed does not block the idempotent retry', async (failure) => {
    const user = userEvent.setup();
    const { posts, failNextPostWith503, loseNextReply, holdNextAvailability, releaseHeldAvailability, eventsTitled } = mount();
    const room = {
      id: 'd8dea1f5-83c9-5ba0-879c-a4dbc7cf84d4',
      name: 'Boardroom',
      capacity: 12,
      floor: 'Floor 3',
      equipment: [],
      color: 'amber',
      isApprovalRequired: false,
      notes: '',
      archivedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } as RoomResponse;
    act(() => setRoomsOuter([room]));

    const input = await screen.findByLabelText('Title');
    await user.clear(input);
    await user.type(input, 'Room retry sync');

    holdNextAvailability();
    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: /Boardroom/i }));

    (failure === 'a 503' ? failNextPostWith503 : loseNextReply)();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect(eventsTitled('Room retry sync')).toHaveLength(1);

    // The availability check started before the POST now lands, reporting the booking the
    // lost reply just committed as a conflict with this very form.
    act(() => releaseHeldAvailability());
    expect(await screen.findAllByText(/Booked by/)).not.toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expectAbsent(screen.queryByLabelText('Title')));

    expect(posts).toHaveLength(2);
    expect(posts[0].key).not.toBeNull();
    expect(posts[1].key).toBe(posts[0].key);
    expect(eventsTitled('Room retry sync')).toHaveLength(1);
  });
});
