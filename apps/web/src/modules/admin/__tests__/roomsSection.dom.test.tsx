import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import type { RoomResponse } from '../../../api/clients/calendar';
import { API_ONLY, envelope, scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { RoomsSection } from '../RoomsSection';

const AT = '2026-11-11T08:30:00.000Z';

function makeRoom(overrides: Partial<RoomResponse> = {}): RoomResponse {
  return {
    id: '0193b2c4-0000-7000-8000-000000000301',
    name: 'Room A · Boardroom',
    floor: 'Floor 2',
    capacity: 12,
    equipment: ['4K Display', 'Whiteboard'],
    color: 'blue',
    isApprovalRequired: true,
    notes: 'Book 24h in advance',
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function setup(opts: { canEdit?: boolean; rooms?: RoomResponse[] } = {}) {
  const rooms: RoomResponse[] = [...(opts.rooms ?? [])];
  const capabilities = ['calendar.settings'];

  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/calendar/rooms?limit=200': () =>
        Response.json({ data: rooms.filter((r) => r.archivedAt === null), nextCursor: null }),
      'GET /v1/calendar/rooms?includeArchived=true&limit=200': () =>
        Response.json({ data: rooms, nextCursor: null }),
      'POST /v1/calendar/rooms': (body) => {
        const b = body as {
          name: string;
          capacity: number;
          floor?: string;
          equipment?: string[];
          color?: string;
          isApprovalRequired?: boolean;
          notes?: string;
        };
        if (rooms.some((r) => r.archivedAt === null && r.name.toLowerCase() === b.name.toLowerCase())) {
          return envelope(409, 'conflict');
        }
        const created = makeRoom({
          id: `0193b2c4-0000-7000-8000-00000000030${rooms.length + 1}`,
          name: b.name,
          capacity: b.capacity,
          floor: b.floor ?? '',
          equipment: b.equipment ?? [],
          color: b.color ?? 'blue',
          isApprovalRequired: b.isApprovalRequired ?? false,
          notes: b.notes ?? '',
        });
        rooms.push(created);
        return Response.json(created, { status: 201 });
      },
      'PATCH /v1/calendar/rooms/0193b2c4-0000-7000-8000-000000000301': (body) => {
        const b = body as Partial<RoomResponse>;
        const idx = rooms.findIndex((r) => r.id === '0193b2c4-0000-7000-8000-000000000301');
        if (rooms[idx].archivedAt !== null) return envelope(409, 'conflict');
        rooms[idx] = { ...rooms[idx], ...b, updatedAt: AT };
        return Response.json(rooms[idx]);
      },
      'POST /v1/calendar/rooms/0193b2c4-0000-7000-8000-000000000301/archive': () => {
        const idx = rooms.findIndex((r) => r.id === '0193b2c4-0000-7000-8000-000000000301');
        rooms[idx] = { ...rooms[idx], archivedAt: AT };
        return Response.json(rooms[idx]);
      },
      'POST /v1/calendar/rooms/0193b2c4-0000-7000-8000-000000000301/unarchive': () => {
        const idx = rooms.findIndex((r) => r.id === '0193b2c4-0000-7000-8000-000000000301');
        rooms[idx] = { ...rooms[idx], archivedAt: null };
        return Response.json(rooms[idx]);
      },
    },
    { migrated: capabilities }
  );
  runtime.setCapabilities(capabilities);

  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={capabilities}>
          <RoomsSection canEdit={opts.canEdit ?? true} />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );

  return { calls, rooms, unmount: view.unmount };
}

afterEach(async () => {
  await tick(10);
});

describe('RoomsSection', () => {
  it('lists active rooms and shows archived rooms when Show archived is toggled', async () => {
    const user = userEvent.setup();
    setup({
      rooms: [
        makeRoom(),
        makeRoom({
          id: '0193b2c4-0000-7000-8000-000000000302',
          name: 'Old Annex',
          floor: 'Floor 1',
          capacity: 4,
          equipment: [],
          isApprovalRequired: false,
          archivedAt: AT,
        }),
      ],
    });

    expect(await screen.findByText('Room A · Boardroom')).toBeTruthy();
    expect(screen.getByText('Floor 2')).toBeTruthy();
    expect(screen.getByText('12 seats')).toBeTruthy();
    expect(screen.getByText('4K Display')).toBeTruthy();
    expect(screen.getByText('Approval required')).toBeTruthy();
    expectAbsent(screen.queryByText('Old Annex'));

    await user.click(screen.getByRole('switch', { name: 'Show archived' }));
    expect(await screen.findByText('Old Annex')).toBeTruthy();
    expect(screen.getByText('Archived')).toBeTruthy();
  });

  it('creates, edits, archives and unarchives a room, and shows 409 duplicate name error', async () => {
    const user = userEvent.setup();
    const { calls } = setup({
      rooms: [makeRoom()],
    });

    expect(await screen.findByText('Room A · Boardroom')).toBeTruthy();

    // Create a room with duplicate name -> 409.
    await user.click(screen.getByRole('button', { name: 'New Room' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'room a · boardroom');
    await user.type(within(dialog).getByLabelText('Capacity'), '6');
    await user.click(within(dialog).getByRole('button', { name: 'Create Room' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('A room with that name already exists.');

    // Create a new room with valid name.
    await user.clear(within(dialog).getByLabelText('Name'));
    await user.type(within(dialog).getByLabelText('Name'), 'Focus Pod');
    await user.type(within(dialog).getByLabelText('Floor'), 'Floor 3');
    await user.type(within(dialog).getByLabelText('Equipment'), 'Webcam, Mic');
    await user.click(within(dialog).getByRole('button', { name: 'Create Room' }));

    expect(await screen.findByText('Focus Pod')).toBeTruthy();
    const postCall = calls.find((c) => c.key === 'POST /v1/calendar/rooms' && (c.body as { name: string }).name === 'Focus Pod');
    expect(postCall?.body).toEqual({
      name: 'Focus Pod',
      capacity: 6,
      floor: 'Floor 3',
      equipment: ['Webcam', 'Mic'],
    });

    // Edit Room A.
    await user.click(screen.getByRole('button', { name: 'Edit Room A · Boardroom' }));
    const editDialog = await screen.findByRole('dialog');
    const capInput = within(editDialog).getByLabelText('Capacity');
    await user.clear(capInput);
    await user.type(capInput, '16');
    await user.click(within(editDialog).getByRole('button', { name: 'Save Room' }));

    expect(await screen.findByText('16 seats')).toBeTruthy();
    expect(calls.find((c) => c.key === 'PATCH /v1/calendar/rooms/0193b2c4-0000-7000-8000-000000000301')?.body).toEqual({
      capacity: 16,
    });

    // Archive Room A, toggle Show archived, and Unarchive it.
    await user.click(screen.getByRole('button', { name: 'Archive Room A · Boardroom' }));
    await user.click(screen.getByRole('switch', { name: 'Show archived' }));
    const unarchiveBtn = await screen.findByRole('button', { name: 'Unarchive Room A · Boardroom' });
    await user.click(unarchiveBtn);
    expect(await screen.findByRole('button', { name: 'Archive Room A · Boardroom' })).toBeTruthy();
  });

  it('says the room was archived when a save meets an archive made meanwhile', async () => {
    const user = userEvent.setup();
    const { rooms } = setup({ rooms: [makeRoom()] });
    await user.click(await screen.findByRole('button', { name: 'Edit Room A · Boardroom' }));
    const editDialog = await screen.findByRole('dialog');
    rooms[0] = { ...rooms[0], archivedAt: AT };
    const capInput = within(editDialog).getByLabelText('Capacity');
    await user.clear(capInput);
    await user.type(capInput, '8');
    await user.click(within(editDialog).getByRole('button', { name: 'Save Room' }));
    const alert = await within(editDialog).findByRole('alert');
    expect(alert.textContent).toBe('This room was archived. Unarchive it before editing.');
  });

  it('renders rooms read-only for members', async () => {
    setup({
      canEdit: false,
      rooms: [makeRoom()],
    });

    expect(await screen.findByText('Room A · Boardroom')).toBeTruthy();
    expect(screen.getByText('Read only')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'New Room' }));
    expectAbsent(screen.queryByRole('button', { name: 'Edit Room A · Boardroom' }));
    expectAbsent(screen.queryByRole('button', { name: 'Archive Room A · Boardroom' }));
  });
});
