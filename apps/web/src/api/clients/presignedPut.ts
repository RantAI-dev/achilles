import { ApiError } from '../errors';
import type { FetchLike } from '../http';
import type { UploadTarget } from './blobs';
import { isDemoBlobUrl } from './fileDownload';

export interface PutBytesOptions {
  signal?: AbortSignal;
  /** Upload progress as a fraction 0..1: 0 before the PUT, then byte fractions, 1 when done. */
  onProgress?: (fraction: number) => void;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
}

/**
 * PUTs bytes to a presigned upload URL with exactly the signed headers, reporting progress.
 * A real URL goes by XMLHttpRequest (fetch cannot report upload progress; no cookies are sent).
 * A demo URL is answered in process by `external` and reports 0 then 1: this URL test is the one
 * place that knows the demo origin, so no component branches on the door.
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
    let res: Response;
    try {
      res = await external(upload.url, { method, headers, body: bytes, signal });
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      if (err instanceof ApiError) throw err;
      throw new ApiError({ status: 502, code: 'upstream_failed', message: 'The upload did not reach storage.' });
    }
    if (signal?.aborted) throw createAbortError();
    if (!res.ok) {
      throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the upload.' });
    }
    onProgress?.(1);
    return;
  }

  let lastFraction = -1;
  const report = (fraction: number) => {
    if (fraction !== lastFraction) {
      lastFraction = fraction;
      onProgress?.(fraction);
    }
  };

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, upload.url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        report(Math.min(1, event.loaded / event.total));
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
      if (xhr.status >= 200 && xhr.status < 300) {
        report(1);
        resolve();
      } else {
        reject(new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the upload.' }));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError({ status: 502, code: 'upstream_failed', message: 'The upload did not reach storage.' }));
    };
    xhr.onabort = () => {
      cleanup();
      reject(createAbortError());
    };
    xhr.send(bytes);
  });
}
