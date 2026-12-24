// Cancelling a large upload: what is being sent stops at once, what the server is already
// checking is removed as soon as it lets go.
import { cancelBlob } from '../../../api/clients/blobs';
import { abortMultipartUpload, getMultipartUpload } from '../../../api/clients/multipartUploads';
import { isApiError } from '../../../api/errors';
import { CHECK_POLL_MS } from './multipartRules';
import { forgetUpload, type MultipartHost } from './multipartState';
import { cancelItem } from './uploadCancel';
import { setStatus, type InternalItem } from './uploadQueueTypes';
import { isBusyAnswer, isLostConnection, pause } from './uploadWaits';

export function discardUpload(
  host: MultipartHost,
  blobId: string,
  item?: InternalItem
): Promise<'gone' | 'attached'> {
  const running = askUntilGone(host, blobId, item);
  host.discards.add(running);
  void running.finally(() => host.discards.delete(running));
  return running;
}

/**
 * Asks until the server holds nothing of this upload. A DELETE answers 409 while the file is
 * checked, so it waits and deletes the ready blob. Answers `attached` when the file got into the
 * Drive instead.
 */
async function askUntilGone(
  host: MultipartHost,
  blobId: string,
  item?: InternalItem
): Promise<'gone' | 'attached'> {
  const { transport } = host.deps;
  const { cutOff } = host;
  for (;;) {
    // Nothing is asked once the queue has ended: it could go out as the next person.
    if (host.lifetime.aborted) return 'gone';
    try {
      try {
        await abortMultipartUpload(transport, blobId, cutOff);
      } catch (err) {
        if (!isApiError(err, 'conflict')) throw err;
        if (host.lifetime.aborted) return 'gone';
        const { upload } = await getMultipartUpload(transport, blobId, cutOff);
        if (upload.state === 'completing' || upload.state === 'verifying') throw new StillChecked();
        if (upload.state === 'ready' && !host.lifetime.aborted) await cancelBlob(transport, blobId, cutOff);
      }
      host.deps.onBlobCancelled?.();
      return 'gone';
    } catch (err) {
      if (isApiError(err, 'conflict')) return 'attached';
      // Any other refusal cannot be talked round; the server drops the upload after a day.
      if (!(err instanceof StillChecked || isLostConnection(err) || isBusyAnswer(err))) return 'gone';
    }
    const state = item?.multipart;
    const woken = new Promise<void>((resolve) => {
      if (state) state.wake = resolve;
    });
    try {
      await pause(host.clock, CHECK_POLL_MS, host.lifetime, woken);
    } catch {
      return 'gone';
    }
  }
}

class StillChecked extends Error {}

/** Cancel on a large row. `ending` is the session going away, which does not wait for an attach. */
export function cancelMultipart(host: MultipartHost, item: InternalItem, ending = false): void {
  const { status, step, assetId } = item.view;
  if (status === 'done' || status === 'cancelled' || status === 'expired') return;
  if (assetId !== null && !ending) return;
  if (item.running && status === 'attaching') {
    cancelItem(host, item.view.id, ending);
    return;
  }
  if (item.view.cancelPending) return;
  // Past the last part the server may be checking, and the row waits to see how that ends.
  const sent = step === 'finishing' || step === 'checking' || step === 'attaching';
  item.cancelled = true;
  item.queued = false;
  item.controller.abort();
  item.view.waiting = false;
  item.view.message = null;
  item.view.error = null;
  item.multipart!.holdsSlot = false;
  const blobId = item.blobId;
  const settle = (as: 'cancelled' | 'done') => {
    item.view.cancelPending = false;
    setStatus(item, as);
    forgetUpload(host.deps.records, item);
    host.emit();
  };
  if (blobId !== null && sent) {
    item.view.cancelPending = true;
    setStatus(item, 'checking');
    host.emit();
    void discardUpload(host, blobId, item).then((outcome) => {
      if (outcome === 'attached') {
        host.deps.onAttached?.();
        settle('done');
      } else settle('cancelled');
    });
  } else {
    settle('cancelled');
    if (blobId !== null) void discardUpload(host, blobId);
  }
  host.pump();
}
