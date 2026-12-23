// Cancelling one upload: what is deleted on the server, and what the row says while that is asked.
import { cancelBlob } from '../../../api/clients/blobs';
import { isApiError } from '../../../api/errors';
import { doorOf, releasePayload, setStatus, type InternalItem, type UploadQueueDeps } from './uploadQueueTypes';

/** The transport sets no deadline, so a cancel during `attaching` bounds its wait itself. */
const ATTACH_CANCEL_WAIT_MS = 30_000;

/** What a cancel needs from its queue. */
export interface CancelHost {
  deps: UploadQueueDeps;
  items: Map<string, InternalItem>;
  emit(): void;
  pump(): void;
}

export function cancelItem(host: CancelHost, id: string, abortAttached: boolean): void {
  const item = host.items.get(id);
  if (!item || item.view.status === 'done' || item.view.status === 'cancelled') return;
  // Once attached, cancelling cannot take the file back. A queue-wide abort still aborts
  // its controller; the row settles done from the attach that already landed.
  if (item.view.assetId !== null && !abortAttached) return;
  // A sent version may have landed, and deleting its blob cannot tell whether shared bytes did,
  // so only the end of the whole queue stops it, and nothing is deleted.
  if (item.version?.sent) {
    if (!abortAttached) return;
    item.cancelled = true;
    item.controller.abort();
    return;
  }
  // A cancel asked while the attach is in flight waits for its answer: aborting now would race
  // the server's commit (DELETE answers 204, then the attach lands, and the row would say
  // cancelled for good). A failed attach sends the DELETE then; a queue-wide abort aborts at once.
  if (!abortAttached && item.running && item.view.status === 'attaching' && item.view.assetId === null) {
    if (item.pendingAttachCancel) return;
    item.pendingAttachCancel = true;
    item.view.cancelPending = true;
    item.attachCancelTimer = setTimeout(() => {
      item.attachCancelTimer = null;
      // No answer within the bound: abort, and let the run go on to the deferred DELETE.
      if (item.pendingAttachCancel) item.controller.abort();
    }, host.deps.attachCancelWaitMs ?? ATTACH_CANCEL_WAIT_MS);
    host.emit();
    return;
  }
  clearAttachCancelWait(item);
  // A settled-failed row keeps its payload for the cancel's answer: if the DELETE fails, the
  // row comes back as failed and Retry still attaches the same ready blob. A running row
  // settles from its own abort instead and never restores.
  const wasFailed = item.view.status === 'failed' && !item.running;
  // A failed row keeps its step, so a Cancel on a failed attach counts as attaching too.
  const wasAttaching = item.view.step === 'attaching';
  const priorRetryable = item.view.retryable;
  item.cancelled = true;
  item.controller.abort();
  if (item.view.assetId === null && item.blobId !== null && !item.cancelDeleteSent) {
    // One DELETE per cancel: a second Cancel while it is under way sends no second one. A
    // pending blob's row goes; a ready unattached one's reservation is released and its
    // bytes are reclaimed in the background.
    item.cancelDeleteSent = true;
    const onGone = () => {
      host.deps.onBlobCancelled?.();
      const current = host.items.get(id);
      if (current && wasFailed && current.view.status === 'cancelled') {
        releasePayload(current);
        host.emit();
      }
    };
    void cancelBlob(doorOf(host.deps, item).transport, item.blobId).then(
      onGone,
      (err) => {
        // Already reclaimed, or cancelled from another tab: nothing is left to cancel.
        if (isApiError(err) && err.status === 404) return onGone();
        // A 409 at the attach step means the server already committed the attach: the file
        // is in the Drive, so the row ends done and the list refreshes.
        // The asset id is unknown (its answer was lost); the panel's done wording needs
        // none and offers no open action for it.
        if (wasAttaching && isApiError(err) && err.status === 409) {
          const current = host.items.get(id);
          if (!current) return;
          current.attachedAfterCancel = true;
          current.view.error = null;
          current.view.message = null;
          setStatus(current, 'done');
          releasePayload(current);
          host.deps.onAttached?.();
          host.emit();
          return;
        }
        if (!wasFailed) return;
        const current = host.items.get(id);
        if (!current || current.view.status !== 'cancelled') return;
        current.cancelled = false;
        current.cancelDeleteSent = false;
        current.view.retryable = priorRetryable;
        current.view.message = 'Could not cancel this upload. Try again.';
        setStatus(current, 'failed');
        host.emit();
      }
    );
  }
  if (!item.running) {
    item.queued = false;
    setStatus(item, 'cancelled');
    const willDelete = item.view.assetId === null && item.blobId !== null;
    if (!wasFailed || !willDelete) releasePayload(item);
    host.emit();
    host.pump();
  }
}

export function clearAttachCancelWait(item: InternalItem): void {
  if (item.attachCancelTimer !== null) {
    clearTimeout(item.attachCancelTimer);
    item.attachCancelTimer = null;
  }
  item.pendingAttachCancel = false;
  item.view.cancelPending = false;
}

/**
 * The deferred cancel's DELETE, sent once the attach failed (or its wait ran out): 204 or
 * 404 ends cancelled, a 409 means the attach landed after all (done, list refreshes), and
 * any other failure brings the row back as failed so Retry or Cancel works again. Runs even
 * when dismissed meanwhile; bounded like the attach wait, as the run holds an upload slot.
 */
export async function finishAttachCancel(deps: UploadQueueDeps, item: InternalItem): Promise<void> {
  if (item.blobId === null || item.cancelDeleteSent) {
    setStatus(item, 'cancelled');
    releasePayload(item);
    return;
  }
  item.cancelDeleteSent = true;
  // Its own timer: dismiss and cancelAll clear the attach wait, and must not lift this bound.
  const bound = AbortSignal.timeout(deps.attachCancelWaitMs ?? ATTACH_CANCEL_WAIT_MS);
  try {
    await cancelBlob(doorOf(deps, item).transport, item.blobId, bound);
  } catch (err) {
    if (isApiError(err) && err.status === 404) {
      // Already gone: nothing is left to cancel, as a landed DELETE.
    } else if (isApiError(err) && err.status === 409) {
      item.attachedAfterCancel = true;
      item.view.error = null;
      item.view.message = null;
      setStatus(item, 'done');
      releasePayload(item);
      deps.onAttached?.();
      return;
    } else if (item.cancelled) {
      setStatus(item, 'cancelled');
      releasePayload(item);
      return;
    } else {
      item.cancelDeleteSent = false;
      item.view.error = null;
      item.view.message = 'Could not cancel this upload. Try again.';
      item.view.retryable = true;
      setStatus(item, 'failed');
      return;
    }
  }
  deps.onBlobCancelled?.();
  setStatus(item, 'cancelled');
  releasePayload(item);
}

/** Best-effort blob delete for the queue's own recoveries; a landed delete frees space. */
export function cancelBlobQuietly(deps: UploadQueueDeps, item: InternalItem, blobId: string): void {
  void cancelBlob(doorOf(deps, item).transport, blobId).then(
    () => deps.onBlobCancelled?.(),
    () => undefined
  );
}
