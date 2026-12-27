// The numbers and words of uploads in parts, and which way a file goes.
import { ERROR_CODES } from '../../../api/error-codes.gen';
import { uploadRefusal, type UploadLimits } from '../../../api/uploadLimits';

/** A larger file goes in parts when the server takes them (or a smaller one, if the single limit is lower). */
export const MULTIPART_THRESHOLD_BYTES = 16 * 1024 * 1024;
// A storage service may limit writes to one key; then this becomes 1.
export const PARTS_AT_ONCE = 3;
/** How many part URLs one request asks for, ahead of need. */
export const PART_URL_BATCH = 6;
/** A URL with less time left than this is renewed before its part is sent. */
export const URL_RENEW_MARGIN_MS = 60_000;
export const CHECK_POLL_MS = 3000;
export const CHECK_SLOW_POLL_MS = 10_000;
export const CHECK_SLOW_AFTER_MS = 60_000;
/** The server drops an unfinished upload after a day, so its resume record dies with it. */
export const UPLOAD_LIFETIME_MS = 24 * 3600 * 1000;
export const RETRY_WAITS_MS = [1000, 2000, 4000, 8000];

export const MULTIPART_MESSAGES = {
  checkFailed: 'The file did not arrive whole. Upload it again',
  tooMany: 'Too many unfinished uploads. Cancel one or try again later',
  notSameFile: 'This is not the same file',
  expired: 'This upload expired. Start it again',
  tooLarge: 'This file is too large to upload.',
  unavailable: 'Uploads are unavailable right now. Try again later.',
  storageFull: ERROR_CODES.workspace_storage_limit_reached.message,
  failed: 'Could not upload this file. Try again.',
} as const;

/** Whether a file of this size is sent in parts. */
export function goesInParts(sizeBytes: number, limits: UploadLimits): boolean {
  // Loose on purpose: limits built without the field must not send anything in parts.
  if (limits.multipartMaxBytes == null) return false;
  return sizeBytes > Math.min(MULTIPART_THRESHOLD_BYTES, limits.maxBytes ?? MULTIPART_THRESHOLD_BYTES);
}

/** The Drive's refusal: a file that goes in parts is held to the limit for those. Chat keeps the single one. */
export function driveUploadRefusal(file: { name: string; size: number }, limits: UploadLimits): string | null {
  const inParts = goesInParts(file.size, limits);
  return uploadRefusal(file, inParts ? { ...limits, maxBytes: limits.multipartMaxBytes } : limits);
}
