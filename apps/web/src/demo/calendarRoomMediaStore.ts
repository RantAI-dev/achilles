// Room photos and videos in the demo store: the records, the cover and count of a room, and the fixture
// media seeded from fixtures/room-media.json. The bytes of a fixture item load on its first download
// (blobs.ts), so the app bundle does not carry them.
import { type RoomMediaKind, roomMediaKindOf } from '../lib/roomMediaLimits';
import type { CalendarStore } from './calendarStore';
import type { BlobRecord } from './chatStore';
import roomMediaFixture from './fixtures/room-media.json';
import usersFixture from './fixtures/users.json';
import type { DemoStore } from './store';

/**
 * The RoomMedia wire shape. Declared by hand until schema.gen.ts carries the room media schemas
 * (regenerated from the W3-24 server); then replace this with components['schemas']['RoomMedia'].
 */
export interface RoomMediaResponse {
  id: string;
  roomId: string;
  blobId: string;
  kind: RoomMediaKind;
  contentType: string;
  sizeBytes: number;
  position: number;
  isCover: boolean;
  hasThumbnail: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RoomMediaRecord {
  id: string;
  orgId: string;
  roomId: string;
  blobId: string;
  /** The small copy the browser uploaded with the photo, or null. */
  thumbnailBlobId: string | null;
  kind: RoomMediaKind;
  contentType: string;
  sizeBytes: number;
  position: number;
  createdAt: string;
  updatedAt: string;
}

interface RoomMediaFixtureItem {
  id: string;
  blobId: string;
  roomId: string;
  position: number;
  file: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export function roomMediaFixtureUrl(file: string): string {
  return new URL(`./fixtures/room-media/${file}`, import.meta.url).href;
}

/** The room's items in display order: by position, then by id (the server's order). */
export function mediaItemsForRoom(calendar: CalendarStore, roomId: string): RoomMediaRecord[] {
  const items: RoomMediaRecord[] = [];
  for (const item of calendar.roomMedia.values()) {
    if (item.roomId === roomId) items.push(item);
  }
  return items.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The cover is the first image in display order; a room with only videos has none. */
export function coverMediaIdFor(items: readonly RoomMediaRecord[]): string | null {
  return items.find((item) => item.kind === 'image')?.id ?? null;
}

export function toRoomMediaResponse(item: RoomMediaRecord, coverMediaId: string | null): RoomMediaResponse {
  return {
    id: item.id,
    roomId: item.roomId,
    blobId: item.blobId,
    kind: item.kind,
    contentType: item.contentType,
    sizeBytes: item.sizeBytes,
    position: item.position,
    isCover: item.id === coverMediaId,
    hasThumbnail: item.thumbnailBlobId !== null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** Closes gaps after a removal or a reorder: positions become 0..n-1 in the current order. */
export function renumberMedia(calendar: CalendarStore, roomId: string, orderedIds: readonly string[], nowIso: string): void {
  orderedIds.forEach((id, index) => {
    const item = calendar.roomMedia.get(id);
    if (!item || item.roomId !== roomId) return;
    item.position = index;
    item.updatedAt = nowIso;
  });
}

/** Loads the fixture media of each seeded room; a room that is not in the store is skipped. */
export function seedRoomMediaFixtures(store: DemoStore): void {
  const ownerId = usersFixture.find((u) => u.orgRole === 'owner')?.id ?? '';
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  for (const item of roomMediaFixture.items as RoomMediaFixtureItem[]) {
    const room = store.calendar.rooms.get(item.roomId);
    const kind = roomMediaKindOf(item.contentType);
    if (!room || kind === null) continue;
    const blob: BlobRecord = {
      id: item.blobId,
      orgId: room.orgId,
      ownerUserId: ownerId,
      filename: item.file,
      contentType: item.contentType,
      sizeBytes: item.sizeBytes,
      sha256: item.sha256,
      status: 'ready',
      createdAt: nowIso,
      uploadedAt: nowIso,
      expiresAt: nowIso,
      expiresAtMs: nowMs,
      stagedBytes: null,
      finalBytes: null,
      detectedType: item.contentType,
      sourceUrl: roomMediaFixtureUrl(item.file),
    };
    store.chat.blobs.set(blob.id, blob);
    store.calendar.roomMedia.set(item.id, {
      id: item.id,
      orgId: room.orgId,
      roomId: item.roomId,
      blobId: item.blobId,
      thumbnailBlobId: null,
      kind,
      contentType: item.contentType,
      sizeBytes: item.sizeBytes,
      position: item.position,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }
}
