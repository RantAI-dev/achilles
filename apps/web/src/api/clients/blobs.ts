import { ApiError } from '../errors';
import type { FetchLike, Transport } from '../http';
import type { components } from '../schema.gen';
import { requireSubtle } from '../../lib/subtleCrypto';

export type BlobResource = components['schemas']['BlobResource'];
export type CreateBlobResponse = components['schemas']['CreateBlobResponse'];

export interface UploadSource {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** A File has both; an upload in parts reads it one slice at a time. */
  slice?(start: number, end: number): Blob;
  lastModified?: number;
}

export interface UploadFileOptions {
  signal?: AbortSignal;
  onCreated?: (blobId: string) => void;
}

export function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await requireSubtle().digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createBlob(
  t: Transport,
  body: { filename: string; contentType: string; sizeBytes: number; sha256: string },
  signal?: AbortSignal
): Promise<CreateBlobResponse> {
  return t.request<CreateBlobResponse>({ method: 'POST', path: '/v1/blobs', body, signal });
}

export function completeBlob(t: Transport, id: string, signal?: AbortSignal): Promise<{ blob: BlobResource }> {
  return t.request<{ blob: BlobResource }>({
    method: 'POST',
    path: `/v1/blobs/${encodeURIComponent(id)}/complete`,
    signal,
  });
}

export function cancelBlob(t: Transport, id: string, signal?: AbortSignal): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: `/v1/blobs/${encodeURIComponent(id)}`,
    signal,
  });
}

/** Reads a file's bytes and their SHA-256 hex: the hashing step every upload starts with. */
export async function hashUploadFile(
  file: UploadSource,
  signal?: AbortSignal
): Promise<{ bytes: ArrayBuffer; sha256: string }> {
  if (signal?.aborted) throw createAbortError();
  const bytes = await file.arrayBuffer();
  if (signal?.aborted) throw createAbortError();
  const sha256 = await sha256Hex(bytes);
  if (signal?.aborted) throw createAbortError();
  return { bytes, sha256 };
}

export type UploadTarget = components['schemas']['UploadTarget'];

/** PUTs bytes to a presigned upload URL with exactly the signed headers. A failed PUT is `upstream_failed`. */
export async function putUploadedBytes(
  external: FetchLike,
  upload: UploadTarget,
  bytes: ArrayBuffer | Blob,
  signal?: AbortSignal
): Promise<void> {
  const headers: Record<string, string> = {};
  for (const h of upload.headers) headers[h.name] = h.value;
  let res: Response;
  try {
    res = await external(upload.url, {
      method: upload.method || 'PUT',
      headers,
      body: bytes,
      signal,
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    if (err instanceof ApiError) throw err;
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'The upload did not reach storage.' });
  }
  if (signal?.aborted) throw createAbortError();
  if (!res.ok) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the upload.' });
  }
}

/**
 * Uploads one file the W1-5 way: create the blob, PUT the bytes to the presigned URL with exactly the
 * signed headers, then complete it. Returns the blob, now `ready`. A failed PUT is `upstream_failed`.
 */
export async function uploadFile(
  t: Transport,
  external: FetchLike,
  file: UploadSource,
  options?: UploadFileOptions
): Promise<BlobResource> {
  const signal = options?.signal;
  const { bytes, sha256 } = await hashUploadFile(file, signal);

  const contentType = file.type || 'application/octet-stream';
  const created = await createBlob(
    t,
    {
      filename: file.name,
      contentType,
      sizeBytes: file.size,
      sha256,
    },
    signal
  );
  options?.onCreated?.(created.blob.id);
  if (signal?.aborted) throw createAbortError();

  await putUploadedBytes(external, created.upload, bytes, signal);
  return (await completeBlob(t, created.blob.id, signal)).blob;
}

/** Fetches a presigned download URL's bytes as a `Blob` (same path in both doors). */
export async function fetchDownload(external: FetchLike, url: string): Promise<Blob> {
  const res = await external(url, { method: 'GET' });
  if (!res.ok) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the download.' });
  }
  return res.blob();
}
