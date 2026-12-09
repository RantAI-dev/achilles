import { describe, expect, it } from 'bun:test';
import type { Transport, TransportRequest } from '../http';
import {
  attachRoomMedia,
  getRoomMediaDownload,
  listRoomMedia,
  removeRoomMedia,
  reorderRoomMedia,
  type RoomMedia,
} from '../clients/roomMedia';

interface Reply {
  status?: number;
  body?: unknown;
}

/** A transport that records each request and answers from `replies`, in order. */
function recordingTransport(replies: Reply[]) {
  const calls: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      calls.push(req);
      const reply = replies.shift() ?? {};
      return reply.body as T;
    },
  };
  return { transport, calls };
}

const ROOM = 'd8dea1f5-83c9-5ba0-879c-a4dbc7cf84d4';
const MEDIA: RoomMedia = {
  id: '0c9f0d1e-0000-4000-8000-000000000001',
  roomId: ROOM,
  blobId: '0c9f0d1e-0000-4000-8000-000000000002',
  kind: 'image',
  contentType: 'image/jpeg',
  sizeBytes: 2048,
  position: 0,
  isCover: true,
  createdAt: '2026-12-09T08:30:00.000Z',
  updatedAt: '2026-12-09T08:30:00.000Z',
};

describe('room media client', () => {
  it('lists every page in order, asking for 50 per page', async () => {
    const { transport, calls } = recordingTransport([
      { body: { data: [MEDIA], nextCursor: 'page-2' } },
      { body: { data: [{ ...MEDIA, id: 'x', position: 1, isCover: false }], nextCursor: null } },
    ]);
    const all = await listRoomMedia(transport, ROOM);
    expect(all.map((m) => m.position)).toEqual([0, 1]);
    expect(calls.map((c) => c.path)).toEqual([
      `/v1/calendar/rooms/${ROOM}/media?limit=50`,
      `/v1/calendar/rooms/${ROOM}/media?limit=50&cursor=page-2`,
    ]);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('attaches a blob with a JSON body and returns the item', async () => {
    const { transport, calls } = recordingTransport([{ body: MEDIA }]);
    expect(await attachRoomMedia(transport, ROOM, MEDIA.blobId)).toEqual(MEDIA);
    expect(calls[0]).toMatchObject({ method: 'POST', path: `/v1/calendar/rooms/${ROOM}/media`, body: { blobId: MEDIA.blobId } });
  });

  it('reorders with the ids in the new order', async () => {
    const { transport, calls } = recordingTransport([{ body: { data: [], nextCursor: null } }]);
    await reorderRoomMedia(transport, ROOM, ['b', 'a']);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: `/v1/calendar/rooms/${ROOM}/media/reorder`,
      body: { mediaIds: ['b', 'a'] },
    });
  });

  it('removes one item by id', async () => {
    const { transport, calls } = recordingTransport([{ body: undefined }]);
    await removeRoomMedia(transport, ROOM, MEDIA.id);
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: `/v1/calendar/rooms/${ROOM}/media/${MEDIA.id}` });
  });

  it('reads the download descriptor for one item', async () => {
    const descriptor = {
      blob: { id: MEDIA.blobId, contentType: 'image/jpeg', sizeBytes: 2048 },
      download: { method: 'GET', url: 'https://blobs.example/x', expiresAt: '2026-12-09T08:35:00.000Z' },
    };
    const { transport, calls } = recordingTransport([{ body: descriptor }]);
    expect(await getRoomMediaDownload(transport, ROOM, MEDIA.id)).toEqual(descriptor as never);
    expect(calls[0]).toMatchObject({ method: 'GET', path: `/v1/calendar/rooms/${ROOM}/media/${MEDIA.id}/download` });
  });
});
