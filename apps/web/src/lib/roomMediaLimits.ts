// Limits for meeting room photos and videos. The server enforces the same numbers in
// crates/achilles-calendar/src/room_media.rs; the browser checks them before it uploads, so a file that
// fails never leaves an orphan blob. The video length is checked here only (the server does not parse
// containers).

export const MAX_ROOM_MEDIA = 10;
export const MAX_ROOM_IMAGE_BYTES = 10_485_760;
export const MAX_ROOM_VIDEO_BYTES = 26_214_400;
export const MAX_ROOM_VIDEO_SECONDS = 60;

export const ROOM_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const ROOM_VIDEO_TYPES = ['video/mp4', 'video/webm'] as const;

export type RoomMediaKind = 'image' | 'video';
export type RoomMediaRejection = 'type' | 'size' | 'duration' | 'count';

export interface RoomMediaFileCheck {
  /** The type `detectMediaType` found in the first bytes, or null. */
  detectedType: string | null;
  sizeBytes: number;
  /** The video length from metadata; null when the browser could not read it. */
  durationSeconds: number | null;
  /** Media items the room already has. */
  currentCount: number;
}

export function roomMediaKindOf(contentType: string): RoomMediaKind | null {
  if ((ROOM_IMAGE_TYPES as readonly string[]).includes(contentType)) return 'image';
  if ((ROOM_VIDEO_TYPES as readonly string[]).includes(contentType)) return 'video';
  return null;
}

/** Returns the first failed rule, or null when the file may be uploaded and attached. */
export function checkRoomMediaFile(file: RoomMediaFileCheck): RoomMediaRejection | null {
  const kind = file.detectedType === null ? null : roomMediaKindOf(file.detectedType);
  if (kind === null) return 'type';
  if (file.currentCount >= MAX_ROOM_MEDIA) return 'count';
  const limit = kind === 'image' ? MAX_ROOM_IMAGE_BYTES : MAX_ROOM_VIDEO_BYTES;
  if (file.sizeBytes > limit) return 'size';
  if (kind === 'video' && file.durationSeconds !== null && file.durationSeconds > MAX_ROOM_VIDEO_SECONDS) {
    return 'duration';
  }
  return null;
}
