// The thumbnail of an upload that has landed.
import type { UploadSource } from '../../../api/clients/blobs';
import { setAssetThumbnail } from '../../../api/clients/workspaceFiles';
import type { Transport } from '../../../api/http';
import { isRasterImage, makeDriveThumbnail } from '../../../lib/driveThumbnail';
import { isRetryableThumbnailError, type ThumbnailRetryGate } from './thumbnailRetry';

export interface UploadThumbnail {
  transport: Transport;
  bytes: ArrayBuffer;
  source: UploadSource;
  assetId: string;
  /** The version the picture is drawn from: every try names it, so a newer version refuses it. */
  versionId: string;
  signal: AbortSignal;
  retries: ThumbnailRetryGate;
  delayMs?: (error: unknown, retriesSoFar: number) => number;
  make?: (source: UploadSource) => Promise<Blob | null>;
  onStored: () => void;
}

/** A thumbnail failure never fails the upload: the first store is part of the row; refused retries run detached. */
export async function storeUploadThumbnail(upload: UploadThumbnail): Promise<void> {
  const { transport, assetId, versionId, signal } = upload;
  try {
    if (!isRasterImage(new Uint8Array(upload.bytes, 0, Math.min(64, upload.bytes.byteLength)))) return;
    // The picker's File is a Blob; only the thumbnail maker needs that wider shape.
    const make = upload.make ?? ((source: UploadSource) => makeDriveThumbnail(source as unknown as Blob));
    const thumbnail = await make(upload.source);
    if (!thumbnail) return;
    // The queue may have ended (unmount, epoch change) while the thumbnail was made.
    if (signal.aborted) return;
    try {
      await setAssetThumbnail(transport, assetId, versionId, thumbnail, signal);
    } catch (error) {
      if (signal.aborted || !isRetryableThumbnailError(error)) return;
      // Detached retries run on the queue gate: only ending the queue stops them,
      // and at most THUMBNAIL_RETRY_CONCURRENCY of their PUTs run at once.
      upload.retries.launchRetry({
        put: (retrySignal) => setAssetThumbnail(transport, assetId, versionId, thumbnail, retrySignal),
        error,
        delayMs: upload.delayMs,
        onStored: upload.onStored,
      });
      return;
    }
    // Inside this try, so a throwing refresh cannot fail the upload either.
    if (signal.aborted) return;
    upload.onStored();
  } catch {
    // The file is stored either way; a missing thumbnail only loses the preview copy.
  }
}
