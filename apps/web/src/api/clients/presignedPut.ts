import { ApiError } from '../errors';
import type { FetchLike } from '../http';
import { createAbortError, putUploadedBytes, type UploadTarget } from './blobs';
import { isDemoBlobUrl } from './fileDownload';

export interface PutBytesOptions {
  signal?: AbortSignal;
  /** Upload progress as a fraction 0..1: 0 before the PUT, then byte fractions, 1 when done. */
  onProgress?: (fraction: number) => void;
}

/** Whether `url` resolves on this origin, where an XHR would send the session cookies. */
export function isSameOriginUrl(url: string): boolean {
  const loc = (globalThis as { location?: { origin?: string; href?: string } }).location;
  if (!loc?.origin || loc.origin === 'null' || !loc.href) return false;
  try {
    return new URL(url, loc.href).origin === loc.origin;
  } catch {
    return false;
  }
}

/** Calls `onProgress` only when the fraction moves, so a repeated event does not repaint. */
export function progressReporter(onProgress?: (fraction: number) => void): (fraction: number) => void {
  let last = -1;
  return (fraction) => {
    if (fraction !== last) {
      last = fraction;
      onProgress?.(fraction);
    }
  };
}

/** An answer to an XHR PUT, or `null` when there was none to read (network lost, or no CORS headers). */
export type XhrAnswer = { status: number; header(name: string): string | null } | null;

/**
 * One PUT by XMLHttpRequest, which unlike fetch reports upload progress. The one XHR path of
 * every upload: callers refuse same-origin targets first and judge the status themselves.
 */
export function xhrPut(
  url: string,
  options: {
    method: string;
    headers: Record<string, string>;
    body: ArrayBuffer | Blob;
    signal?: AbortSignal;
    onFraction: (fraction: number) => void;
  }
): Promise<XhrAnswer> {
  const { method, headers, body, signal, onFraction } = options;
  return new Promise<XhrAnswer>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onFraction(Math.min(1, event.loaded / event.total));
      }
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      xhr.abort();
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.onload = () => {
      cleanup();
      resolve({ status: xhr.status, header: (name) => xhr.getResponseHeader(name) });
    };
    xhr.onerror = () => {
      cleanup();
      resolve(null);
    };
    xhr.onabort = () => {
      cleanup();
      reject(createAbortError());
    };
    xhr.send(body);
  });
}

/** The refusal of a same-origin upload target, the same text as a storage refusal. */
export function storageRefused(status = 502): ApiError {
  return new ApiError({ status, code: 'upstream_failed', message: 'Storage refused the upload.' });
}

/**
 * PUTs bytes to a presigned upload URL with exactly the signed headers, reporting progress.
 * A real URL goes by XMLHttpRequest (fetch cannot report upload progress): a same-origin target
 * is refused because XHR sends cookies there, while a cross-origin upload without credentials
 * sends none. A demo URL is answered in process by `external` and reports 0 then 1: this URL
 * test is the one place that knows the demo origin, so no component branches on the door.
 */
export async function putBytesWithProgress(
  external: FetchLike,
  upload: UploadTarget,
  bytes: ArrayBuffer | Blob,
  options: PutBytesOptions = {}
): Promise<void> {
  const { signal, onProgress } = options;
  if (signal?.aborted) throw createAbortError();
  const headers: Record<string, string> = {};
  for (const h of upload.headers) headers[h.name] = h.value;
  const method = upload.method || 'PUT';

  if (isDemoBlobUrl(upload.url)) {
    onProgress?.(0);
    await putUploadedBytes(external, upload, bytes, signal);
    onProgress?.(1);
    return;
  }

  if (isSameOriginUrl(upload.url)) throw storageRefused();

  const report = progressReporter(onProgress);
  const answer = await xhrPut(upload.url, { method, headers, body: bytes, signal, onFraction: report });
  if (answer === null) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'The upload did not reach storage.' });
  }
  if (answer.status < 200 || answer.status >= 300) throw storageRefused();
  report(1);
}
