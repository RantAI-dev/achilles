// Adding a photo uploads its small copy next to it and attaches both; a video uploads once; a copy that
// fails is skipped and the photo still attaches. The browser's canvas is stubbed; the rest is the demo door.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TransportRequest } from '../../../api/http';
import type { RoomResponse } from '../../../api/clients/calendar';
import { DEMO_ROOM_A_ID, DEMO_ROOM_A_NAME, pngFile, renderOnDemo, stubMediaBrowser } from '../../../components/rooms/__tests__/demoRoomHarness';
import { tick } from '../../../auth/__tests__/fakeServer';
import { RoomMediaEditor } from '../RoomMediaEditor';

const AT = '2026-12-01T00:00:00.000Z';
const WEBP_HEAD = [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20];
const MP4_HEAD = [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00];

let restoreUrls: () => void = () => {};
let restoreCanvas: () => void = () => {};

/** A canvas that encodes WebP, and a bitmap of 1200 by 800 unless `failDecode` is set. */
function stubCanvas(failDecode: boolean): () => void {
  const original = { bitmap: globalThis.createImageBitmap, canvas: globalThis.OffscreenCanvas };
  globalThis.createImageBitmap = (async () => {
    if (failDecode) throw new Error('decode failed');
    return { width: 1200, height: 800, close() {} };
  }) as unknown as typeof createImageBitmap;
  globalThis.OffscreenCanvas = class {
    constructor(_width: number, _height: number) {}
    getContext() {
      return { drawImage() {} };
    }
    convertToBlob() {
      return Promise.resolve(new Blob([new Uint8Array(WEBP_HEAD.concat(new Array(48).fill(0)))], { type: 'image/webp' }));
    }
  } as unknown as typeof OffscreenCanvas;
  return () => {
    globalThis.createImageBitmap = original.bitmap;
    globalThis.OffscreenCanvas = original.canvas;
  };
}

beforeEach(() => {
  restoreUrls = stubMediaBrowser();
});

afterEach(async () => {
  cleanup();
  restoreUrls();
  restoreCanvas();
  await tick(10);
});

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

/** The requests a test sends: blob uploads, and the attach call for the room. */
function recorder() {
  const requests: TransportRequest[] = [];
  return {
    requests,
    onRequest: (req: TransportRequest) => requests.push(req),
    uploads: () => requests.filter((r) => r.method === 'POST' && r.path === '/v1/blobs'),
    attach: () => requests.find((r) => r.method === 'POST' && r.path === `/v1/calendar/rooms/${DEMO_ROOM_A_ID}/media`),
  };
}

describe('adding a room photo with a thumbnail', () => {
  it('uploads the photo and its small copy, then attaches both', async () => {
    restoreCanvas = stubCanvas(false);
    const rec = recorder();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { onRequest: rec.onRequest });
    await screen.findByText('2 of 10');
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.setup().upload(input, pngFile('lobby.png'));
    expect(await screen.findByText('3 of 10')).toBeTruthy();

    expect(rec.uploads()).toHaveLength(2);
    const attach = rec.attach();
    expect(attach?.body).toMatchObject({ thumbnailBlobId: expect.any(String) });
    expect((attach?.body as { thumbnailBlobId: string }).thumbnailBlobId).not.toBe((attach?.body as { blobId: string }).blobId);
  });

  it('uploads a video once and attaches it without a thumbnail', async () => {
    restoreCanvas = stubCanvas(false);
    const rec = recorder();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { onRequest: rec.onRequest });
    await screen.findByText('2 of 10');
    const bytes = new Uint8Array(MP4_HEAD.concat(new Array(48).fill(0)));
    const video = new File([bytes], 'tour.mp4', { type: 'video/mp4' });
    await userEvent.setup().upload(container.querySelector('input[type="file"]') as HTMLInputElement, video);
    expect(await screen.findByText('3 of 10', {}, { timeout: 15_000 })).toBeTruthy();

    expect(rec.uploads()).toHaveLength(1);
    expect(rec.attach()?.body).not.toHaveProperty('thumbnailBlobId');
  }, 20_000);

  it('still attaches the photo when its small copy cannot be made', async () => {
    restoreCanvas = stubCanvas(true);
    const rec = recorder();
    const { container } = renderOnDemo(<RoomMediaEditor room={demoRoomA()} />, { onRequest: rec.onRequest });
    await screen.findByText('2 of 10');
    await userEvent.setup().upload(container.querySelector('input[type="file"]') as HTMLInputElement, pngFile('lobby.png'));
    expect(await screen.findByText('3 of 10')).toBeTruthy();

    expect(rec.uploads()).toHaveLength(1);
    expect(rec.attach()?.body).not.toHaveProperty('thumbnailBlobId');
  });
});
