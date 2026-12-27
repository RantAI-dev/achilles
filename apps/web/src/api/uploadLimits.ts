import { formatBytes } from '../lib/formatBytes';
import type { components } from './schema.gen';

type MeResponse = components['schemas']['MeResponse'];

/**
 * What the signed-in session knows about uploads: the largest file the server accepts, in
 * bytes (`null` when none is known), and whether object storage is configured at all. An
 * older server that sends neither field behaves as it always did: storage assumed on, the
 * limit learned only from a refused upload.
 */
export interface UploadLimits {
  maxBytes: number | null;
  storageConfigured: boolean;
  /** The largest file sent in parts; `null` means this server takes no uploads in parts. */
  multipartMaxBytes: number | null;
}

/** The one sentence every storage-off surface shares: the refusal, and the Drive note. */
export const STORAGE_OFF_MESSAGE = 'Uploads are turned off here. Ask your administrator to set up file storage.';

/** The limits of a session that has not named any: storage on, no known size limit. */
export const UNKNOWN_UPLOAD_LIMITS: UploadLimits = {
  maxBytes: null,
  storageConfigured: true,
  multipartMaxBytes: null,
};

/** Reads the limits off a `/me` answer; a server without the fields leaves them unknown. */
export function uploadLimitsFromMe(
  me:
    | (Pick<MeResponse, 'maxUploadBytes' | 'isStorageConfigured'> &
        Partial<Pick<MeResponse, 'maxMultipartUploadBytes'>>)
    | null
    | undefined
): UploadLimits {
  if (!me || me.isStorageConfigured === undefined) return UNKNOWN_UPLOAD_LIMITS;
  return {
    maxBytes: me.maxUploadBytes ?? null,
    storageConfigured: me.isStorageConfigured,
    multipartMaxBytes: me.maxMultipartUploadBytes ?? null,
  };
}

/**
 * Why one file must not be uploaded, in words for the person picking it, or `null` when it
 * may go. The refusal is checked before any request; the server still answers `413`/`503`
 * for a limit that changed while the page was open.
 */
export function uploadRefusal(file: { name: string; size: number }, limits: UploadLimits): string | null {
  if (!limits.storageConfigured) {
    return STORAGE_OFF_MESSAGE;
  }
  if (limits.maxBytes !== null && file.size > limits.maxBytes) {
    return `"${file.name}" is larger than the ${formatBytes(limits.maxBytes, Math.floor)} limit for one file.`;
  }
  return null;
}
