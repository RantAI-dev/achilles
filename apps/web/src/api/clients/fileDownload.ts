import { ApiError } from '../errors';
import type { FetchLike } from '../http';

/** The demo door's blob origin; presigned URLs there are fetched in process, never navigated to. */
export const DEMO_BLOB_PREFIX = 'https://blobs.demo.invalid/';

export function isDemoBlobUrl(url: string): boolean {
  return url.startsWith(DEMO_BLOB_PREFIX);
}

/**
 * Triggers a browser file download for a real presigned URL or a demo `blobs.demo.invalid` URL.
 * The demo bytes become a `blob:` URL typed `contentType` (plain `createObjectURL`, not the media
 * guard in `objectUrls`: the anchor's `download` saves the bytes, they never render on this origin).
 */
export async function triggerFileDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string,
  contentType = 'application/octet-stream'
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
    const objectUrl = URL.createObjectURL(new Blob([blob], { type: contentType }));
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
