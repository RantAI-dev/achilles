import { ApiError } from '../errors';
import type { FetchLike } from '../http';
import { createMediaObjectUrl, holdObjectUrl } from '../queries/objectUrls';

/** The demo door's blob origin; presigned URLs there are fetched in process, never navigated to. */
export const DEMO_BLOB_PREFIX = 'https://blobs.demo.invalid/';

export function isDemoBlobUrl(url: string): boolean {
  return url.startsWith(DEMO_BLOB_PREFIX);
}

/**
 * The `src` of a media element for a file's inline URL. A real presigned URL streams as it is (Range
 * included); a demo URL is fetched through `externalFetch` into a held `blob:` URL, because an element
 * cannot load the demo origin. `revoke` releases the hold.
 */
export async function resolveInlineMediaSrc(
  externalFetch: FetchLike,
  url: string,
  contentType: string,
  signal?: AbortSignal
): Promise<{ src: string; revoke: () => void }> {
  if (!isDemoBlobUrl(url)) return { src: url, revoke: () => {} };
  const res = await externalFetch(url, { method: 'GET', signal });
  if (!res.ok) {
    throw new ApiError({ status: 502, code: 'upstream_failed', message: 'Storage refused the download.' });
  }
  const src = createMediaObjectUrl(await res.blob(), contentType);
  return { src, revoke: holdObjectUrl(src) };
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
 * trusted for a user file. Recordings use `triggerTypedFileDownload` to keep their `video/mp4` type.
 */
export async function triggerFileDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string
): Promise<void> {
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
