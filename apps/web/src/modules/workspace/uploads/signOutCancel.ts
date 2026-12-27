// Sign-out: the last moment the server can still be told about a large upload. One DELETE each
// and no waiting for a check, which the server's own clean-up ends.
import { cancelBlob } from '../../../api/clients/blobs';
import { abortMultipartUpload } from '../../../api/clients/multipartUploads';
import { forgetUpload, type MultipartHost } from './multipartState';
import { clearAttachCancelWait } from './uploadCancel';
import { isSettled, setStatus } from './uploadQueueTypes';

/** Stops every unfinished large upload. Null when the server holds none of them. */
export function stopLargeUploads(host: MultipartHost, signal: AbortSignal): Promise<unknown> | null {
  const deletes: Promise<void>[] = [];
  for (const item of host.items.values()) {
    const { status, step, assetId, retryable } = item.view;
    const over = isSettled(status) && !(status === 'failed' && retryable);
    if (!item.multipart || over || assetId !== null) continue;
    // One may be under way; a cancel that still waits for the attach has not sent its own.
    const asked = item.cancelDeleteSent || (item.view.cancelPending && !item.pendingAttachCancel);
    item.cancelled = true;
    item.queued = false;
    clearAttachCancelWait(item);
    item.controller.abort();
    // Settled, so that the reset after the logout sends nothing for it again.
    setStatus(item, 'cancelled');
    const { blobId } = item;
    if (blobId !== null && !asked) {
      // A file that passed its check is a blob; anything earlier is still an upload.
      const send = step === 'attaching' ? cancelBlob : abortMultipartUpload;
      deletes.push(send(host.deps.transport, blobId, signal));
    }
    forgetUpload(host.deps.records, item);
  }
  host.emit();
  return deletes.length > 0 ? Promise.allSettled(deletes) : null;
}
