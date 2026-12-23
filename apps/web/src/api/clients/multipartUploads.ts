import { ApiError } from '../errors';
import type { FetchLike, Transport } from '../http';
import { createAbortError } from './blobs';
import { isDemoBlobUrl } from './fileDownload';
import { isSameOriginUrl, progressReporter, storageRefused, xhrPut, type PutBytesOptions } from './presignedPut';

export type MultipartUploadState = 'open' | 'completing' | 'verifying' | 'ready' | 'failed' | 'aborted';

export interface UploadedPart {
  partNumber: number;
  sizeBytes: number;
  etag: string;
}

/** Written by hand from the contract; it moves to the generated schema when the server routes land. */
export interface MultipartUpload {
  blobId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  state: MultipartUploadState;
  partSizeBytes: number;
  partCount: number;
  /** What storage has, only while `open`; empty otherwise. */
  uploadedParts: UploadedPart[];
  createdAt: string;
  expiresAt: string;
}

export interface StartMultipartUploadRequest {
  filename: string;
  contentType: string;
  sizeBytes: number;
  spaceId?: string;
}

export interface PartUrl {
  partNumber: number;
  url: string;
  sizeBytes: number;
}

export interface PartUrlsResponse {
  parts: PartUrl[];
  expiresAt: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

type UploadResponse = { upload: MultipartUpload };

const uploadPath = (blobId: string) => `/v1/blobs/multipart/${encodeURIComponent(blobId)}`;

export function startMultipartUpload(
  t: Transport,
  body: StartMultipartUploadRequest,
  signal?: AbortSignal
): Promise<UploadResponse> {
  return t.request<UploadResponse>({ method: 'POST', path: '/v1/workspace/uploads/multipart', body, signal });
}

export function getPartUrls(
  t: Transport,
  blobId: string,
  partNumbers: number[],
  signal?: AbortSignal
): Promise<PartUrlsResponse> {
  return t.request<PartUrlsResponse>({
    method: 'POST',
    path: `${uploadPath(blobId)}/parts`,
    body: { partNumbers },
    signal,
  });
}

/** Answers 202 while the file is checked and 200 once it is `ready`; both carry the upload. */
export function completeMultipartUpload(
  t: Transport,
  blobId: string,
  parts: CompletedPart[],
  signal?: AbortSignal
): Promise<UploadResponse> {
  return t.request<UploadResponse>({ method: 'POST', path: `${uploadPath(blobId)}/complete`, body: { parts }, signal });
}

export function getMultipartUpload(t: Transport, blobId: string, signal?: AbortSignal): Promise<UploadResponse> {
  return t.request<UploadResponse>({ method: 'GET', path: uploadPath(blobId), signal });
}

export function abortMultipartUpload(t: Transport, blobId: string, signal?: AbortSignal): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: uploadPath(blobId), signal });
}

/** No answer to read: status 0, as the fetch transport reports a lost connection. */
function noAnswer(): ApiError {
  return new ApiError({ status: 0, code: 'upstream_failed', message: 'The upload did not reach storage.' });
}

function etagOrThrow(etag: string | null, status: number): string {
  if (!etag) throw storageRefused(status);
  return etag;
}

async function putDemoPart(
  external: FetchLike,
  url: string,
  part: Blob,
  signal?: AbortSignal
): Promise<string> {
  let res: Response;
  try {
    res = await external(url, { method: 'PUT', body: part, signal });
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw createAbortError();
    if (err instanceof ApiError) throw err;
    throw noAnswer();
  }
  if (signal?.aborted) throw createAbortError();
  if (!res.ok) throw storageRefused(res.status);
  return etagOrThrow(res.headers.get('etag'), res.status);
}

/**
 * PUTs one part to its presigned URL and returns the ETag, sending no header of our own, so the
 * URL's signature holds. Fails with an `AbortError`, or an `ApiError` whose status tells the cause:
 * 0 when there was no readable answer (network lost, or an expired URL answered without CORS
 * headers, so ask for a new URL), otherwise the answer's own status.
 */
export async function putPart(
  external: FetchLike,
  url: string,
  part: Blob,
  options: PutBytesOptions = {}
): Promise<string> {
  const { signal, onProgress } = options;
  if (signal?.aborted) throw createAbortError();
  // A typed Blob would add a Content-Type header the URL was not signed with.
  const body = part.type === '' ? part : new Blob([part], { type: '' });
  const report = progressReporter(onProgress);

  if (isDemoBlobUrl(url)) {
    report(0);
    const etag = await putDemoPart(external, url, body, signal);
    report(1);
    return etag;
  }

  if (isSameOriginUrl(url)) throw storageRefused();
  const answer = await xhrPut(url, { method: 'PUT', headers: {}, body, signal, onFraction: report });
  if (answer === null) throw noAnswer();
  if (answer.status < 200 || answer.status >= 300) throw storageRefused(answer.status);
  const etag = etagOrThrow(answer.header('ETag'), answer.status);
  report(1);
  return etag;
}
