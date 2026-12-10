// The cover thumbnail downloads the small copy of the cover directly: no media list, and no request at
// all for a room without a cover.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, waitFor } from '@testing-library/react';
import type { TransportRequest } from '../../../api/http';
import { RoomCoverThumb } from '../RoomCoverThumb';
import { type RoomMediaRoom } from '../roomMediaRoom';
import { DEMO_ROOM_A_ID, DEMO_ROOM_A_NAME, renderOnDemo, stubMediaBrowser } from './demoRoomHarness';
import { tick } from '../../../auth/__tests__/fakeServer';

const COVER_ID = '50462df5-f23f-5970-98b9-0044a184f844';

let restoreUrls: () => void = () => {};

beforeEach(() => {
  restoreUrls = stubMediaBrowser();
});

afterEach(async () => {
  cleanup();
  restoreUrls();
  await tick(10);
});

function room(coverMediaId: string | null): RoomMediaRoom {
  return { id: DEMO_ROOM_A_ID, name: DEMO_ROOM_A_NAME, floor: 'Floor 3', capacity: 12, coverMediaId, mediaCount: 2 };
}

describe('RoomCoverThumb', () => {
  it('downloads the cover as its thumbnail variant, with no media list', async () => {
    const requests: TransportRequest[] = [];
    renderOnDemo(<RoomCoverThumb room={room(COVER_ID)} />, { onRequest: (req) => requests.push(req) });

    await waitFor(() => {
      expect(requests.some((r) => r.path.includes('/download'))).toBe(true);
    });
    const downloads = requests.filter((r) => r.path.includes('/download'));
    expect(downloads).toHaveLength(1);
    expect(downloads[0].path).toBe(`/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media/${COVER_ID}/download?variant=thumbnail`);
    expect(requests.some((r) => r.path.endsWith('/media') || r.path.includes('/media?'))).toBe(false);
  });

  it('makes no request for a room without a cover', async () => {
    const requests: TransportRequest[] = [];
    renderOnDemo(<RoomCoverThumb room={room(null)} />, { onRequest: (req) => requests.push(req) });
    await tick(20);
    expect(requests).toEqual([]);
  });
});
