import { ApiError } from '../errors';
import type { FetchLike } from '../http';

/** The demo door's blob origin; presigned URLs there are fetched in process, never navigated to. */
export const DEMO_BLOB_PREFIX = 'https://blobs.demo.invalid/';

export function isDemoBlobUrl(url: string): boolean {
  return url.startsWith(DEMO_BLOB_PREFIX);
}

async function triggerDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string,
  blobType: string
): Promise<void> {
  const anchor = document.createElement('a');
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  if (isDemoBlobUrl(url)) {
    const res = await externalFetch(url, { method: 'GET' });
    if (!res.ok) {
      throw new ApiError({
        status: 502,
        code: 'upstream_failed',
        message: 'Storage refused the download.',
      });
    }
    const blob = await res.blob();
    // Plain `createObjectURL`, not the media guard in `objectUrls`: the anchor's `download`
    // saves the bytes, they never render on this origin.
    const objectUrl = URL.createObjectURL(new Blob([blob], { type: blobType }));
    anchor.href = objectUrl;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return;
  }
  anchor.href = url;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/**
 * Triggers a browser file download for a real presigned URL or a demo `blobs.demo.invalid` URL.
 * The saved Blob is always typed `application/octet-stream`: a server-supplied type is never
 * trusted for a user file (the `contentType` argument is accepted for caller compatibility and
 * ignored). Recordings use `triggerTypedFileDownload` to keep their `video/mp4` type.
 */
export async function triggerFileDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string,
  contentType?: string
): Promise<void> {
  void contentType;
  return triggerDownload(externalFetch, url, filename, 'application/octet-stream');
}

/** Like `triggerFileDownload`, but the saved Blob carries the caller's own type (recordings). */
export async function triggerTypedFileDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string,
  blobType: string
): Promise<void> {
  return triggerDownload(externalFetch, url, filename, blobType);
}
