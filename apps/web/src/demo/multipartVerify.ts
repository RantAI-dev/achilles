// The background check of a completed upload in parts: completing -> verifying -> ready or failed.
import { randomUuid } from '../lib/randomUuid';
import type { JobRunReport } from './callsJobs';
import { computeSha256Hex, MAX_SIZE_BYTES } from './handlers/blobs';
import { closeUpload, type DemoMultipartUpload } from './multipartStore';
import { sniffFileType } from './sniffFileType';
import type { DemoStore } from './store';

/** As many bytes as the server reads to name a type (`MEDIA_PROBE_BYTES`). */
const SNIFF_BYTES = 16_384;
/** As many bytes of an image as the server reads to find its frame header. */
const IMAGE_HEAD_BYTES = 1_048_576;
const RESERVATION_EXTEND_MS = 3600 * 1000;

/** Books the next step on the wall clock, for a browser session. */
export function scheduleCheck(store: DemoStore, blobId: string): void {
  const { multipart } = store.workspaceFiles;
  const timer = setTimeout(() => {
    void advanceCheck(store, blobId, true);
  }, multipart.stepMs);
  (timer as { unref?: () => void }).unref?.();
  multipart.timers.set(blobId, timer);
}

/** One step of one upload's check. `timed` books the following step too. */
export function advanceCheck(store: DemoStore, blobId: string, timed: boolean): Promise<void> {
  const { multipart } = store.workspaceFiles;
  const running = multipart.checks.get(blobId);
  if (running) return running;
  clearTimeout(multipart.timers.get(blobId));
  multipart.timers.delete(blobId);

  const upload = multipart.uploads.get(blobId);
  if (upload?.state === 'completing') {
    upload.state = 'verifying';
    if (timed) scheduleCheck(store, blobId);
  } else if (upload?.state === 'verifying') {
    const check = finishCheck(store, upload).finally(() => multipart.checks.delete(blobId));
    multipart.checks.set(blobId, check);
    return check;
  }
  return Promise.resolve();
}

/** The `blobs.verify` job of the test clock: one step for each of the org's checks. */
export async function runBlobChecks(store: DemoStore, orgId: string): Promise<JobRunReport> {
  const due = [...store.workspaceFiles.multipart.uploads.values()].filter(
    (upload) => upload.orgId === orgId && (upload.state === 'completing' || upload.state === 'verifying')
  );
  let failed = 0;
  for (const upload of due) {
    await advanceCheck(store, upload.blobId, false);
    if ((upload.state as string) === 'failed') failed += 1;
  }
  return { processed: due.length, succeeded: due.length - failed, failed, retried: 0 };
}

interface Checked {
  content: Blob;
  sha256: string;
  detectedType: string | null;
  headBytes: Uint8Array | null;
}

async function checkContent(upload: DemoMultipartUpload): Promise<Checked> {
  const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
  // Composed from the part Blobs, so nothing is copied into memory here.
  const content = new Blob(parts.map((part) => part.blob));
  const head = new Uint8Array(await content.slice(0, SNIFF_BYTES).arrayBuffer());
  const detectedType = sniffFileType(head);
  // A large file is never read whole into one buffer: its `sha256` here is a hash over the parts'
  // hashes, which still differs when any byte does.
  const sha256 = await computeSha256Hex(
    upload.sizeBytes <= MAX_SIZE_BYTES
      ? new Uint8Array(await content.arrayBuffer())
      : new TextEncoder().encode(parts.map((part) => part.sha256).join(''))
  );
  // Registering an image reads its dimensions without awaiting, so keep that head at hand.
  const headBytes = detectedType?.startsWith('image/')
    ? new Uint8Array(await content.slice(0, IMAGE_HEAD_BYTES).arrayBuffer())
    : null;
  return { content, sha256, detectedType, headBytes };
}

async function finishCheck(store: DemoStore, upload: DemoMultipartUpload): Promise<void> {
  const { multipart, reservations } = store.workspaceFiles;
  const refused = multipart.failNextCheck;
  multipart.failNextCheck = false;
  // A file that changed on disk after it was picked can no longer be read: that fails the check.
  const checked = refused ? null : await checkContent(upload).catch(() => null);
  const blob = store.chat.blobs.get(upload.blobId);
  // The store may have been reset while the parts were read.
  if (multipart.uploads.get(upload.blobId) !== upload || !blob) return;

  if (checked === null) {
    closeUpload(store, upload, 'failed');
  } else {
    upload.state = 'ready';
    upload.parts.clear();
    blob.status = 'ready';
    blob.finalBlob = checked.content;
    blob.sha256 = checked.sha256;
    blob.detectedType = checked.detectedType;
    blob.headBytes = checked.headBytes;
    blob.uploadedAt = store.nowIso();
    const reservation = reservations.get(blob.id);
    if (reservation) {
      reservation.expiresAtMs = Math.max(reservation.expiresAtMs, Date.now() + RESERVATION_EXTEND_MS);
    }
    store.audit(upload.orgId, 'blob.uploaded', 'blob', blob.id, undefined, upload.userId);
  }
  store.eventBus.publishToUser(upload.orgId, upload.userId, {
    id: randomUuid(),
    type: checked === null ? 'blob.failed' : 'blob.verified',
    occurredAt: store.nowIso(),
    tenantId: upload.orgId,
    data: { blobId: upload.blobId },
  });
}
