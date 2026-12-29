import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoomResponse } from '../../../api/clients/calendar';
import { tick } from '../../../auth/__tests__/fakeServer';
import {
  DEMO_ROOM_A_ID,
  DEMO_ROOM_A_NAME,
  renderOnDemo,
  stubMediaBrowser,
} from '../../../components/rooms/__tests__/demoRoomHarness';
import { expectAbsent } from '../../../test/expectAbsent';
import { EventFormRoom } from '../EventFormRoom';

const AT = '2026-12-01T00:00:00.000Z';
const ROOM_B_ID = '6d763044-f20f-57bb-b062-1223a31350fd';
const ROOM_A_COVER_ID = '50462df5-f23f-5970-98b9-0044a184f844';
const ROOM_B_NAME = 'Room B · Product Studio';

/** Room A has the demo's two photos and a cover; Room B has no media. */
function rooms(): RoomResponse[] {
  const base = { equipment: [], color: 'blue', isApprovalRequired: false, notes: '', archivedAt: null, createdAt: AT, updatedAt: AT, capacity: 12, floor: 'Floor 3' };
  return [
    { ...base, id: DEMO_ROOM_A_ID, name: DEMO_ROOM_A_NAME, coverMediaId: ROOM_A_COVER_ID, mediaCount: 2 } as RoomResponse,
    { ...base, id: ROOM_B_ID, name: 'Room B · Product Studio', floor: 'Floor 2', capacity: 6, coverMediaId: null, mediaCount: 0 } as RoomResponse,
  ];
}

async function renderPicker() {
  const view = renderOnDemo(
    <EventFormRoom rooms={rooms()} roomId="" onChange={() => {}} required={false} conflicts={[]} timeZone="UTC" />
  );
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Add room' }));
  return view;
}

let restoreUrls: () => void = () => {};

beforeEach(() => {
  restoreUrls = stubMediaBrowser();
});

afterEach(async () => {
  cleanup();
  restoreUrls();
  await tick(10);
});

describe('room picker photos', () => {
  it('shows the photos button only for a room that has media', async () => {
    await renderPicker();

    expect(await screen.findByRole('button', { name: `View photos of ${DEMO_ROOM_A_NAME}` })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: `View photos of ${ROOM_B_NAME}` }));
  });

  it('keeps the select button and the photos button apart', async () => {
    const user = userEvent.setup();
    await renderPicker();
    const photos = await screen.findByRole('button', { name: `View photos of ${DEMO_ROOM_A_NAME}` });
    const select = screen.getByRole('button', { name: new RegExp(`^${DEMO_ROOM_A_NAME}`) });

    expect(select.contains(photos)).toBe(false);
    await waitFor(() => expect(select.querySelector('img')?.getAttribute('alt')).toBe(''));
    await user.click(select);
    expectAbsent(screen.queryByRole('dialog', { name: DEMO_ROOM_A_NAME }));
  });

  it('opens the gallery at photo 1 of 2 and moves with the arrow keys', async () => {
    const user = userEvent.setup();
    await renderPicker();
    await user.click(await screen.findByRole('button', { name: `View photos of ${DEMO_ROOM_A_NAME}` }));

    expect(await screen.findByRole('dialog', { name: DEMO_ROOM_A_NAME })).toBeTruthy();
    expect(screen.getByText('1 of 2')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('img', { name: `${DEMO_ROOM_A_NAME}, photo 1 of 2` })).toBeTruthy()
    );

    await user.keyboard('{ArrowRight}');
    expect(screen.getByText('2 of 2')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('img', { name: `${DEMO_ROOM_A_NAME}, photo 2 of 2` })).toBeTruthy()
    );

    await user.keyboard('{ArrowLeft}');
    expect(screen.getByText('1 of 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Previous photo' }).hasAttribute('disabled')).toBe(true);
  });
});
