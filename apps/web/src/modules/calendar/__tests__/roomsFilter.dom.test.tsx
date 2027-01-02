// The Rooms view filters by one sentence, "Rooms for [size] with [equipment]", read from two menus.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { expectAbsent } from '../../../test/expectAbsent';
import { installLayoutStubs, mountView, restoreLayoutStubs, roomRow, roomsHandlers } from './calendarFullDay.harness';

const ROOMS = [
  roomRow({ name: 'Boardroom', capacity: 12, equipment: ['4K Display', 'Whiteboard'] }),
  roomRow({ id: '0193b2c4-0000-7000-8000-000000000202', name: 'Huddle', capacity: 4, equipment: ['Video Bar'] }),
];

beforeEach(installLayoutStubs);
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const count = () => document.querySelector('[data-rooms-count]')?.textContent?.replace(/\s+/g, ' ').trim();

describe('rooms sentence filter', () => {
  it('narrows the rooms by size and equipment and shows the picked value in the sentence', async () => {
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([], ROOMS) });
    await screen.findByText('Huddle');
    expect(screen.getByText('Rooms for')).toBeTruthy();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Room size: Any size' }));
    await user.click(await screen.findByRole('menuitemradio', { name: '10+ people' }));
    await waitFor(() => expectAbsent(screen.queryByText('Huddle')));
    expect(screen.getByText('Boardroom')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Room size: 10+ people' })).toBeTruthy();
    // NumberFlow draws the digit in a shadow root, so only the fixed part is readable here.
    expect(count()).toBe('of 2 rooms');

    await user.click(screen.getByRole('button', { name: 'Room size: 10+ people' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Any size' }));
    await user.click(screen.getByRole('button', { name: 'Equipment: Any equipment' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Video Bar' }));
    await waitFor(() => expectAbsent(screen.queryByText('Boardroom')));
    expect(screen.getByText('Huddle')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Equipment: Video Bar' })).toBeTruthy();
  });

  it('offers Show all rooms when nothing fits, and it clears both filters', async () => {
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([], ROOMS) });
    await screen.findByText('Huddle');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Room size: Any size' }));
    await user.click(await screen.findByRole('menuitemradio', { name: '10+ people' }));
    await user.click(screen.getByRole('button', { name: 'Equipment: Any equipment' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Video Bar' }));
    expect(await screen.findByText('No room fits these filters')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Show all rooms' }));
    await screen.findByText('Huddle');
    expect(screen.getByText('Boardroom')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Room size: Any size' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Equipment: Any equipment' })).toBeTruthy();
  });

  it('stops filtering by an equipment that no room has after the rooms reload', async () => {
    let rooms = ROOMS;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountView('rooms', '2026-12-15', {
      handlers: { 'GET /v1/calendar/rooms': () => Response.json({ data: rooms, nextCursor: null }) },
      queryClient,
    });
    await screen.findByText('Huddle');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Equipment: Any equipment' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Video Bar' }));
    await waitFor(() => expectAbsent(screen.queryByText('Boardroom')));

    rooms = [ROOMS[0]!, { ...ROOMS[1]!, equipment: ['Speakerphone'] }];
    await queryClient.invalidateQueries();
    expect(await screen.findByRole('button', { name: 'Equipment: Any equipment' })).toBeTruthy();
    expect(screen.getByText('Boardroom')).toBeTruthy();
    expect(screen.getByText('Huddle')).toBeTruthy();
  });

  it('moves the focus to the sentence after Show all rooms', async () => {
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([], ROOMS) });
    await screen.findByText('Huddle');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Room size: Any size' }));
    await user.click(await screen.findByRole('menuitemradio', { name: '10+ people' }));
    await user.click(screen.getByRole('button', { name: 'Equipment: Any equipment' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Video Bar' }));
    await user.click(await screen.findByRole('button', { name: 'Show all rooms' }));
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Room size: Any size'));
  });
});
