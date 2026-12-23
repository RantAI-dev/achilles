// The run of one upload that goes in a single request, a new file or a new version.
import { completeBlob, createAbortError, hashUploadFile } from '../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../api/clients/presignedPut';
import { attachWorkspaceFile, initWorkspaceUpload } from '../../../api/clients/workspaceFiles';
import { isApiError } from '../../../api/errors';
import { uploadRefusal, type UploadLimits } from '../../../api/uploadLimits';
import type { ThumbnailRetryGate } from './thumbnailRetry';
import { cancelBlobQuietly, clearAttachCancelWait } from './uploadCancel';
import { UploadRefusedError } from './uploadErrors';
import { doorOf, setStatus, type InternalItem, type UploadQueueDeps, type UploadStep } from './uploadQueueTypes';
import { storeUploadThumbnail } from './uploadThumbnail';

/** What one run needs from its queue. */
export interface RunHost {
  deps: UploadQueueDeps;
  thumbnailRetries: ThumbnailRetryGate;
  limits(): UploadLimits;
  emit(): void;
}

/** One file in one PUT: hash, init, upload, complete, attach or version, from the step the item resumes at. */
export async function runSingleUpload(host: RunHost, item: InternalItem): Promise<void> {
  const { transport, external } = doorOf(host.deps, item);
  const signal = () => item.controller.signal;
  let step: UploadStep = item.resumeStep;
  let finishingRecoveries = 0;
  for (;;) {
    if (signal().aborted) throw createAbortError();
    setStatus(item, step);
    // Marked before the row is shown, so no Cancel is offered for a request that is going out.
    if (step === 'attaching' && item.version) {
      item.version.sent = true;
      item.view.noCancel = true;
    }
    host.emit();
    if (step === 'hashing' || step === 'starting') {
      // The limits may have changed while this file waited its turn or before its retry.
      const limits = host.limits();
      const refusal = uploadRefusal(item.source!, limits);
      if (refusal) throw new UploadRefusedError(refusal, limits.storageConfigured);
    }
    if (step === 'hashing') {
      const hashed = await hashUploadFile(item.source!, signal());
      item.bytes = hashed.bytes;
      item.sha256 = hashed.sha256;
      item.resumeStep = 'starting';
      step = 'starting';
    } else if (step === 'starting') {
      const file = {
        filename: item.source!.name,
        contentType: item.source!.type || 'application/octet-stream',
        sizeBytes: item.source!.size,
        sha256: item.sha256!,
      };
      const created = item.version
        ? await item.version.start(file, signal())
        : await initWorkspaceUpload(
            transport,
            { ...file, ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}) },
            signal()
          );
      item.blobId = created.blob.id;
      item.upload = created.upload;
      if (signal().aborted) {
        // Cancel landed while init was in flight and saw no blob yet: delete the pending
        // blob this late answer just created. The loop-top abort check settles the row.
        cancelBlobQuietly(host.deps, item, created.blob.id);
      }
      item.resumeStep = 'uploading';
      step = 'uploading';
    } else if (step === 'uploading') {
      item.view.progress = 0;
      await putBytesWithProgress(external, item.upload!, item.bytes!, {
        signal: signal(),
        onProgress: (fraction) => {
          item.view.progress = fraction;
          host.emit();
        },
      });
      item.view.progress = 1;
      item.resumeStep = 'finishing';
      step = 'finishing';
    } else if (step === 'finishing') {
      try {
        await completeBlob(transport, item.blobId!, signal());
      } catch (err) {
        // A 409 conflict means the PUT is missing or wrong: re-PUT while the target is
        // ahead, else cancel and start again, instead of retrying complete forever. One
        // automatic recovery per run; a second conflict fails at the step retry resumes from.
        if (!isApiError(err, 'conflict')) throw err;
        const uploadAhead =
          item.upload !== null && Date.parse(item.upload.expiresAt) > Date.now();
        if (finishingRecoveries >= 1) {
          item.resumeStep = uploadAhead ? 'uploading' : 'starting';
          item.view.step = item.resumeStep;
          if (!uploadAhead && item.blobId !== null) {
            cancelBlobQuietly(host.deps, item, item.blobId);
            item.blobId = null;
            item.upload = null;
          }
          throw err;
        }
        finishingRecoveries += 1;
        if (uploadAhead) {
          item.resumeStep = 'uploading';
          step = 'uploading';
        } else {
          if (item.blobId !== null) {
            cancelBlobQuietly(host.deps, item, item.blobId);
          }
          item.blobId = null;
          item.upload = null;
          item.resumeStep = 'starting';
          step = 'starting';
        }
        continue;
      }
      item.resumeStep = 'attaching';
      step = 'attaching';
    } else if (item.version) {
      const made = await item.version.send(item.blobId!, signal());
      item.view.note = made.note;
      landed(host, item, made.assetId);
      await tryThumbnail(host, item, made.assetId, made.versionId);
      return;
    } else {
      const asset = await attachWorkspaceFile(
        transport,
        {
          blobId: item.blobId!,
          ...(item.view.spaceId ? { spaceId: item.view.spaceId } : {}),
        },
        signal()
      );
      landed(host, item, asset.id);
      if (asset.currentVersion) await tryThumbnail(host, item, asset.id, asset.currentVersion.id);
      return;
    }
  }
}

function landed(host: RunHost, item: InternalItem, assetId: string): void {
  item.view.assetId = assetId;
  clearAttachCancelWait(item);
  host.emit();
  host.deps.onAttached?.();
}

async function tryThumbnail(host: RunHost, item: InternalItem, assetId: string, versionId: string): Promise<void> {
  if (!item.bytes || !item.source) return;
  await storeUploadThumbnail({
    transport: doorOf(host.deps, item).transport,
    bytes: item.bytes,
    source: item.source,
    assetId,
    versionId,
    signal: item.controller.signal,
    retries: host.thumbnailRetries,
    delayMs: host.deps.thumbnailRetryDelayMs,
    make: host.deps.makeThumbnail,
    onStored: () => host.deps.onThumbnailStored?.(),
  });
}
