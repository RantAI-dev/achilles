import { ApiError } from '../errors';
import type { FetchLike, Transport } from '../http';
import type { components } from '../schema.gen';

export type BlobResource = components['schemas']['BlobResource'];
export type CreateBlobResponse = components['schemas']['CreateBlobResponse'];

export interface UploadSource {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createBlob(
  t: Transport,
  body: { filename: string; contentType: string; sizeBytes: number; sha256: string }
): Promise<CreateBlobResponse> {
  return t.request<CreateBlobResponse>({ method: 'POST', path: '/v1/blobs', body });
}

export function completeBlob(t: Transport, id: string): Promise<{ blob: BlobResource }> {
  return t.request<{ blob: BlobResource }>({
    method: 'POST',
    path: `/v1/blobs/${encodeURIComponent(id)}/complete`,
  });
}

/**
 * Uploads one file the W1-5 way: create the blob, PUT the bytes to the presigned URL with exactly the
 * signed headers, then complete it. Returns the blob, now `ready`. A failed PUT is `upstream_failed`.
 */
export async function uploadFile(t: Transport, external: FetchLike, file: UploadSource): Promise<BlobResource> {
  const bytes = await file.arrayBuffer();
  const contentType = file.type || 'application/octet-stream';
  const created = await createBlob(t, {
    filename: file.name,
    contentType,
    sizeBytes: file.size,
    sha256: await sha256Hex(bytes),
  });
  const headers: Record<string, string> = {};
  for (const h of created.upload.headers) headers[h.name] = h.value;
  let res: Response;
  try {
    res = await external(created.upload.url, { method: created.upload.method || 'PUT', headers, body: bytes });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'The upload did not reach storage.' });
  }
  if (!res.ok) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the upload.' });
  }
  return (await completeBlob(t, created.blob.id)).blob;
}

/** Fetches a presigned download URL's bytes as a `Blob` (same path in both doors). */
export async function fetchDownload(external: FetchLike, url: string): Promise<Blob> {
  const res = await external(url, { method: 'GET' });
  if (!res.ok) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the download.' });
  }
  return res.blob();
}
