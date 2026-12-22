import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoomResponse } from '../../../api/clients/calendar';
import { resetObjectUrlRefCounts } from '../../../api/queries/objectUrls';
import {
  DEMO_ROOM_A_ID,
  DEMO_ROOM_A_NAME,
  pngFile,
  renderOnDemo,
  stubMediaBrowser,
} from '../../../components/rooms/__tests__/demoRoomHarness';
import { tick } from '../../../auth/__tests__/fakeServer';
import { SECURE_CONTEXT_MESSAGE } from '../../../lib/subtleCrypto';
import { expectAbsent } from '../../../test/expectAbsent';
import { RoomsFormDialog } from '../RoomsFormDialog';
import { RoomMediaEditor } from '../RoomMediaEditor';

const AT = '2026-12-01T00:00:00.000Z';

function demoRoomA(): RoomResponse {
  return {
    id: DEMO_ROOM_A_ID,
    name: DEMO_ROOM_A_NAME,
    floor: 'Floor 3',
    capacity: 12,
    equipment: [],
    color: 'blue',
    isApprovalRequired: false,
    notes: '',
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

let restoreUrls: () => void = () => {};

beforeEach(() => {
  restoreUrls = stubMediaBrowser();
});

afterEach(async () => {
  cleanup();
  // The store reset clears held object URLs only once useChat is loaded; without this the next file in
  // the same bun process inherits these URLs.
  resetObjectUrlRefCounts();
  restoreUrls();
  await tick(10);
});

/** The room's list items in order, so a test can read which photo sits where. */
function items(): HTMLElement[] {
  return screen.getAllByRole('listitem');
}

describe('RoomMediaEditor', () => {
  it('lists the room photos in order and marks the first photo as the cover', async () => {
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);

    expect(await screen.findByText('2 of 10')).toBeTruthy();
    const rows = items();
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Cover')).toBeTruthy();
    expectAbsent(within(rows[1]).queryByText('Cover'));
    expect(within(rows[1]).getByRole('button', { name: 'Set as cover: photo 2' })).toBeTruthy();
  });

  it('uploads a photo and adds it to the end of the room', async () => {
    const user = userEvent.setup();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);
    await screen.findByText('2 of 10');

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, pngFile('lobby.png'));

    expect(await screen.findByText('3 of 10')).toBeTruthy();
    expect(items()).toHaveLength(3);
    expect(within(items()[2]).getByRole('button', { name: 'Remove photo 3' })).toBeTruthy();
  });

  it('asks before it removes a photo, then removes it', async () => {
    const user = userEvent.setup();
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);
    await screen.findByText('2 of 10');

    await user.click(screen.getByRole('button', { name: 'Remove photo 2' }));
    expect(screen.getByText('Remove this photo from the room?')).toBeTruthy();
    expect(screen.getByText('2 of 10')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Confirm remove photo 2' }));
    expect(await screen.findByText('1 of 10')).toBeTruthy();
    expect(items()).toHaveLength(1);
  });

  it('moves a photo later, so the next photo takes the first place and the cover', async () => {
    const user = userEvent.setup();
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);
    await screen.findByText('2 of 10');

    const before = items().map((row) => row.dataset.mediaId);
    await user.click(screen.getByRole('button', { name: 'Move later: photo 1' }));

    await waitFor(() => expect(items()[0].dataset.mediaId).toBe(before[1]));
    expect(items()[1].dataset.mediaId).toBe(before[0]);
    expect(within(items()[0]).getByText('Cover')).toBeTruthy();
    expectAbsent(within(items()[1]).queryByText('Cover'));
  });

  it('shows the matching message when a file is not a photo or video', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);
    await screen.findByText('2 of 10');

    const pdf = new File(['%PDF-1.7 test'], 'menu.pdf', { type: 'application/pdf' });
    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, pdf);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Only JPEG, PNG or WebP photos and MP4 or WebM videos.');
    expect(screen.getByText('2 of 10')).toBeTruthy();
  });
});

/** Fails the attach step with `code`, and a message no user should see. */
function failAttach(code: string, status: number) {
  return (path: string, init?: RequestInit) =>
    init?.method === 'POST' && path === `/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media`
      ? Response.json(
          { error: { code, message: 'pq: insert into meeting_room_media failed (SQLSTATE 23505)', requestId: 'r1' } },
          { status }
        )
      : null;
}

describe('RoomMediaEditor upload failures', () => {
  it('shows plain text for an unknown failure, never the server message', async () => {
    const user = userEvent.setup();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, {
      override: failAttach('internal', 500),
    });
    await screen.findByText('2 of 10');

    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, pngFile('lobby.png'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not add this file. Try again.');
    expect(alert.textContent).not.toContain('SQLSTATE');
    expect(screen.getByText('2 of 10')).toBeTruthy();
  });

  it('picks the text by code when the room is full on the server', async () => {
    const user = userEvent.setup();
    const { container } = renderOnDemo(
      <RoomMediaEditor room={demoRoomA()} />,
      { override: failAttach('room_media_limit_reached', 409) }
    );
    await screen.findByText('2 of 10');

    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, pngFile('lobby.png'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('A room can have up to 10 photos and videos.');
    expect(alert.textContent).not.toContain('SQLSTATE');
  });

  it('says why a conflict blocks the upload instead of asking to retry', async () => {
    const user = userEvent.setup();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, {
      override: failAttach('conflict', 409),
    });
    await screen.findByText('2 of 10');

    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, pngFile('lobby.png'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('This file is already in the room, or the room is archived.');
  });

  it('shows plain text when removing a photo fails', async () => {
    const user = userEvent.setup();
    const failRemove = (path: string, init?: RequestInit) =>
      init?.method === 'DELETE' && path.startsWith(`/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media/`)
        ? Response.json(
            { error: { code: 'internal', message: 'pq: delete failed (SQLSTATE 40001)', requestId: 'r2' } },
            { status: 500 }
          )
        : null;
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { override: failRemove });
    await screen.findByText('2 of 10');

    await user.click(screen.getByRole('button', { name: 'Remove photo 2' }));
    await user.click(screen.getByRole('button', { name: 'Confirm remove photo 2' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not save the change. Try again.');
    expect(alert.textContent).not.toContain('SQLSTATE');
    expect(screen.getByText('2 of 10')).toBeTruthy();
  });

  it('asks to retry when removing a photo hits a busy server, not missing storage', async () => {
    const user = userEvent.setup();
    const failRemoveBusy = (path: string, init?: RequestInit) =>
      init?.method === 'DELETE' && path.startsWith(`/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media/`)
        ? Response.json(
            { error: { code: 'unavailable', message: 'pq: update failed (SQLSTATE 55P03)', requestId: 'r3' } },
            { status: 503, headers: { 'Retry-After': '5' } }
          )
        : null;
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { override: failRemoveBusy });
    await screen.findByText('2 of 10');

    await user.click(screen.getByRole('button', { name: 'Remove photo 2' }));
    await user.click(screen.getByRole('button', { name: 'Confirm remove photo 2' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not save the change. Try again.');
    expect(alert.textContent).not.toContain('storage is not available');
    expect(alert.textContent).not.toContain('SQLSTATE');
    expect(screen.getByText('2 of 10')).toBeTruthy();
  });

  it('reports missing storage when reordering answers Retry-After 60', async () => {
    const user = userEvent.setup();
    const failReorderUnavailable = (path: string, init?: RequestInit) =>
      init?.method === 'POST' && path === `/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media/reorder`
        ? Response.json(
            { error: { code: 'unavailable', message: 'pq: update failed (SQLSTATE 55P03)', requestId: 'r4' } },
            { status: 503, headers: { 'Retry-After': '60' } }
          )
        : null;
    renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { override: failReorderUnavailable });
    await screen.findByText('2 of 10');

    await user.click(screen.getByRole('button', { name: 'Move later: photo 1' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Photo and video storage is not available right now. Try again later.');
    expect(alert.textContent).not.toContain('SQLSTATE');
    expect(screen.getByText('2 of 10')).toBeTruthy();
  });

  it('keeps the HTTPS message when the browser has no Web Crypto', async () => {
    const user = userEvent.setup();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />);
    await screen.findByText('2 of 10');
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: original.getRandomValues.bind(original),
        randomUUID: original.randomUUID.bind(original),
      },
      configurable: true,
    });
    try {
      await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, pngFile('lobby.png'));

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain(SECURE_CONTEXT_MESSAGE);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });
});

describe('RoomsFormDialog media section', () => {
  it('says to add photos after the room exists when creating a room', async () => {
    renderOnDemo(<RoomsFormDialog room={null} onOpenChange={() => {}} />);

    expect(await screen.findByText('Add photos and videos after you create the room.')).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Photos and videos' }));
  });
});
