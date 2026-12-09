// The browser's checks before a room photo or video uploads (W3-24). A file that fails never leaves an
// orphan blob. The server repeats the type, size and count checks; the duration is checked only here.
import { ApiError } from '../errors';
import { detectMediaType, SNIFF_PREFIX_BYTES } from '../../lib/mediaSniff';
import type { RoomMediaRejection } from '../../lib/roomMediaLimits';

const REJECTIONS: Record<RoomMediaRejection, { status: number; code: string; message: string }> = {
  type: {
    status: 415,
    code: 'unsupported_media_type',
    message: 'Use a JPEG, PNG or WebP photo, or an MP4 or WebM video.',
  },
  size: {
    status: 413,
    code: 'payload_too_large',
    message: 'Photos can be at most 10 MB and videos at most 25 MB.',
  },
  duration: { status: 400, code: 'invalid_request', message: 'Videos can be at most 60 seconds long.' },
  count: {
    status: 409,
    code: 'room_media_limit_reached',
    message: 'The room already has 10 photos and videos. Remove one before adding another.',
  },
};

/** A file the browser refused before uploading; `reason` says which rule it broke. */
export class RoomMediaRejectedError extends ApiError {
  readonly reason: RoomMediaRejection;

  constructor(reason: RoomMediaRejection) {
    const spec = REJECTIONS[reason];
    super({ status: spec.status, code: spec.code, message: spec.message });
    this.reason = reason;
  }
}

/** The type from the first 64 bytes of the file, or null when it is not an accepted photo or video. */
export async function sniffRoomMediaType(file: Blob): Promise<string | null> {
  const head = new Uint8Array(await file.slice(0, SNIFF_PREFIX_BYTES).arrayBuffer());
  return detectMediaType(head);
}

/**
 * The video length from the browser's metadata, or null when it cannot be read (no document, an
 * unsupported codec, or no answer in time). A null length skips the duration rule.
 */
export function readVideoDuration(file: Blob, timeoutMs = 5000): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: number | null) => {
      if (timer !== null) clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(value);
    };
    video.preload = 'metadata';
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => finish(null);
    timer = setTimeout(() => finish(null), timeoutMs);
    video.src = url;
  });
}
