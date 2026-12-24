// What one file sent in parts carries beside its row.
import type { MultipartUpload } from '../../../api/clients/multipartUploads';
import type { UploadLimits } from '../../../api/uploadLimits';
import type { ResumeRecord } from './resumeRecords';
import type { ThumbnailRetryGate } from './thumbnailRetry';
import type { InternalItem, UploadQueueDeps } from './uploadQueueTypes';
import type { UploadClock } from './uploadWaits';

export interface MultipartState {
  partSizeBytes: number;
  /** SHA-256 of each part hashed so far; a resume holds the chosen file against them. */
  digests: Record<number, string>;
  /** The ETag of each part storage has; such a part is never sent again. */
  etags: Map<number, string>;
  /** Parts storage holds with other bytes: only another ETag counts as sent. */
  stale: Map<number, string>;
  /** Bytes of the parts in flight. */
  loaded: Map<number, number>;
  startedAt: number;
  lastModified: number | null;
  /** What the next run does before anything else: after a reload, a chosen file or a retry. */
  first: 'restore' | 'match' | 'refresh' | null;
  /** True while this upload takes the one place for sending a large file. */
  holdsSlot: boolean;
  release: (() => void) | null;
  /** Ends the wait for the check early; `woken` keeps a message that came before the wait. */
  wake: (() => void) | null;
  woken: boolean;
  waiting: number;
}

/** What a run or a cancel of a large upload needs from its queue. */
export interface MultipartHost {
  deps: UploadQueueDeps;
  items: Map<string, InternalItem>;
  retries: ThumbnailRetryGate;
  clock: UploadClock;
  /** Ends with the queue, at a sign-out, a switch or a reload: nothing new is asked after it. */
  lifetime: AbortSignal;
  /** The cancels still asking the server, which a sign-out waits for. */
  discards: Set<Promise<unknown>>;
  /** Ends their requests at a sign-out's limit: answered later, they would be the next person's. */
  cutOff: AbortSignal;
  limits(): UploadLimits;
  emit(): void;
  pump(): void;
}

export function newMultipartState(startedAt: number, lastModified: number | null): MultipartState {
  return {
    partSizeBytes: 0,
    digests: {},
    etags: new Map(),
    stale: new Map(),
    loaded: new Map(),
    startedAt,
    lastModified,
    first: null,
    holdsSlot: false,
    release: null,
    wake: null,
    woken: false,
    waiting: 0,
  };
}

export function partCountOf(item: InternalItem): number {
  return Math.ceil(item.view.sizeBytes! / item.multipart!.partSizeBytes);
}

export function partBytes(item: InternalItem, partNumber: number): number {
  const size = item.multipart!.partSizeBytes;
  return Math.min(size, item.view.sizeBytes! - (partNumber - 1) * size);
}

/** The parts storage holds at their full size. */
export function storedParts(item: InternalItem, upload: MultipartUpload): Map<number, string> {
  return new Map(
    upload.uploadedParts
      .filter((part) => part.sizeBytes === partBytes(item, part.partNumber))
      .map((part) => [part.partNumber, part.etag])
  );
}

export function sameEtag(a: string, b: string): boolean {
  return a.replaceAll('"', '') === b.replaceAll('"', '');
}

/** The row's bytes: what storage has plus what is in flight, never less than it showed before. */
export function countProgress(item: InternalItem): void {
  const state = item.multipart!;
  let sent = 0;
  for (const partNumber of state.etags.keys()) sent += partBytes(item, partNumber);
  for (const [partNumber, bytes] of state.loaded) {
    if (!state.etags.has(partNumber)) sent += bytes;
  }
  item.view.sentBytes = Math.max(item.view.sentBytes ?? 0, sent);
  item.view.progress = item.view.sentBytes / item.view.sizeBytes!;
}

export function saveRecord(records: UploadQueueDeps['records'], item: InternalItem): void {
  const state = item.multipart!;
  if (!records || item.blobId === null || item.cancelled) return;
  const record: ResumeRecord = {
    blobId: item.blobId,
    name: item.view.name,
    size: item.view.sizeBytes!,
    lastModified: state.lastModified,
    spaceId: item.view.spaceId,
    partSizeBytes: state.partSizeBytes,
    digests: state.digests,
    startedAt: state.startedAt,
  };
  records.write(record);
}

/** A row nobody can go on with gives up its record, its lock and its file. */
export function forgetUpload(records: UploadQueueDeps['records'], item: InternalItem): void {
  if (item.blobId !== null) records?.remove(item.blobId);
  item.multipart!.release?.();
  item.multipart!.release = null;
  item.source = null;
}
