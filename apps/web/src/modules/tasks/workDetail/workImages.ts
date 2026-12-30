// Shared helpers for Work description images in both server and demo modes.
import {
  cancelBlob,
  completeBlob,
  createAbortError,
  createBlob,
  hashUploadFile,
  type BlobResource,
} from '../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../api/clients/presignedPut';
import { formatUserFacingError, isApiError } from '../../../api/errors';
import type { FetchLike, Transport } from '../../../api/http';
import { isBlobImageSrc } from '../../../components/markdown/urlPolicy';

export const BLOB_SRC_PREFIX = '/v1/blobs/';
export const MAX_CREATE_IMAGES = 20;

const BLOB_SRC_SCAN_RE = /\/v1\/blobs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

export function blobIdFromSrc(src: string): string | null {
  return isBlobImageSrc(src) ? src.slice(BLOB_SRC_PREFIX.length) : null;
}

/** Unique `/v1/blobs/<uuid>` ids referenced in a Markdown string, preserving first-seen order. */
export function extractBlobIdsFromMarkdown(markdown: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  BLOB_SRC_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLOB_SRC_SCAN_RE.exec(markdown)) !== null) {
    const id = match[1].toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function isAbortFailure(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
}

export function formatImageUploadError(err: unknown): string {
  if (isApiError(err, 'payload_too_large')) {
    return 'This image is too large to upload.';
  }
  if (isApiError(err, 'workspace_storage_limit_reached')) {
    return err.message || 'Workspace storage is full. Delete files or empty Trash to free space.';
  }
  return formatUserFacingError(err, 'The image upload failed.');
}

/** Reads natural image dimensions from a local File when the browser supports it; never throws. */
export async function readLocalImageDimensions(file: File): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      if (size.width > 0 && size.height > 0) return size;
    } catch {
      // Fall back below when createImageBitmap is unavailable or rejects.
    }
  }
  return { width: 0, height: 0 };
}

/**
 * Uploads one image file through the shared blob protocol:
 * hash -> POST /v1/blobs -> PUT bytes with progress -> POST /v1/blobs/{id}/complete.
 * Cancels the pending blob if aborted or failed before completion.
 */
export async function uploadWorkBlob(
  transport: Transport,
  external: FetchLike,
  file: File,
  options: { signal: AbortSignal; onProgress: (fraction: number) => void },
): Promise<BlobResource> {
  const { signal, onProgress } = options;
  let blobId: string | null = null;
  let completed = false;
  try {
    const { bytes, sha256 } = await hashUploadFile(file, signal);
    const created = await createBlob(
      transport,
      {
        filename: file.name || 'image',
        contentType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        sha256,
      },
      signal,
    );
    blobId = created.blob.id;
    if (signal.aborted) throw createAbortError();
    await putBytesWithProgress(external, created.upload, bytes, { signal, onProgress });
    if (signal.aborted) throw createAbortError();
    const { blob } = await completeBlob(transport, blobId, signal);
    completed = true;
    return blob;
  } catch (err) {
    if (blobId && !completed) {
      void cancelBlob(transport, blobId).catch(() => {});
    }
    throw err;
  }
}
