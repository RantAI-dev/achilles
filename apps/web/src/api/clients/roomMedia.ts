// Room photos and videos (W3-24). Every call goes to the `calendar.settings` transport, so the blob lives
// in the same door as the room. The uploads themselves go through clients/blobs.ts (`uploadFile`).
import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages, type PageResponse } from './pages';

type S = components['schemas'];

export type DownloadBlobResponse = S['DownloadBlobResponse'];

// Declared by hand until schema.gen.ts carries the room media schemas. Replace each with
// components['schemas'][...] once the regenerated file lands.

/** One photo or video of a room; the cover is the first image in position order. */
export interface RoomMedia {
  id: string;
  roomId: string;
  blobId: string;
  kind: 'image' | 'video';
  contentType: string;
  sizeBytes: number;
  position: number;
  isCover: boolean;
  createdAt: string;
  updatedAt: string;
}

export type RoomMediaPage = PageResponse<RoomMedia>;

const enc = encodeURIComponent;

function mediaPath(roomId: string): string {
  return `/v1/calendar/rooms/${enc(roomId)}/media`;
}

/** Every item of the room, in position order, across all pages. */
export function listRoomMedia(t: Transport, roomId: string, signal?: AbortSignal): Promise<RoomMedia[]> {
  return fetchAllPages<RoomMedia>(t, mediaPath(roomId), 50, signal);
}

/** Attaches a ready blob as the room's last item; the server reads the type from the blob's bytes. */
export function attachRoomMedia(t: Transport, roomId: string, blobId: string): Promise<RoomMedia> {
  return t.request<RoomMedia>({ method: 'POST', path: mediaPath(roomId), body: { blobId } });
}

/** Sets the order to exactly the room's current ids; the returned page is the new order. */
export function reorderRoomMedia(t: Transport, roomId: string, mediaIds: readonly string[]): Promise<RoomMediaPage> {
  return t.request<RoomMediaPage>({
    method: 'POST',
    path: `${mediaPath(roomId)}/reorder`,
    body: { mediaIds: [...mediaIds] },
  });
}

export function removeRoomMedia(t: Transport, roomId: string, mediaId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `${mediaPath(roomId)}/${enc(mediaId)}` });
}

/** The download descriptor; the bytes come from `fetchDownload` (clients/blobs.ts). */
export function getRoomMediaDownload(t: Transport, roomId: string, mediaId: string): Promise<DownloadBlobResponse> {
  return t.request<DownloadBlobResponse>({
    method: 'GET',
    path: `${mediaPath(roomId)}/${enc(mediaId)}/download`,
  });
}
