// The shapes the Drive upload queue holds and answers with, and the changes every part of it makes.
import type { UploadSource, UploadTarget } from '../../../api/clients/blobs';
import type { UploadLimits } from '../../../api/uploadLimits';
import type { FetchLike, Transport } from '../../../api/http';
import type { MultipartState } from './multipartState';
import type { ResumeRecords } from './resumeRecords';
import type { UploadClock } from './uploadWaits';
import type { VersionUpload } from './versionUpload';

/** One step of an upload, in order. A failed item names the step it failed at. */
export type UploadStep = 'hashing' | 'starting' | 'uploading' | 'finishing' | 'checking' | 'attaching';
/** `interrupted` waits for the same file after a reload; `expired` can only be dismissed. */
export type UploadStatus = UploadStep | 'done' | 'failed' | 'cancelled' | 'interrupted' | 'expired';

const SETTLED_STATUSES: ReadonlySet<UploadStatus> = new Set(['done', 'failed', 'cancelled', 'expired']);

export function isSettled(status: UploadStatus): boolean {
  return SETTLED_STATUSES.has(status);
}

/** What the uploads panel shows for one file. */
export interface UploadItem {
  id: string;
  name: string;
  status: UploadStatus;
  /** The current step, or the step a failure stopped at. */
  step: UploadStep | null;
  /** Uploaded fraction 0..1 while uploading; 1 once the PUT has landed. */
  progress: number;
  error: unknown;
  /** Why the client itself refused this file before any request (over the limit, storage off). */
  message?: string | null;
  /** False only where retrying cannot help: the storage limit, or a file over the size limit. */
  retryable: boolean;
  /** True while a cancel asked during `attaching` waits for the attach answer (the panel shows Cancelling…). */
  cancelPending?: boolean;
  spaceId: string | null;
  assetId: string | null;
  /** The file this upload is a new version of; unset for a new file. */
  versionOf?: string;
  /** True once the request that makes the version was sent: there is no Cancel from then on. */
  noCancel?: boolean;
  /** What a landed upload has to tell beside its success. */
  note?: string | null;
  /** True when the refusal is one that Trash can help with. */
  offersTrash?: boolean;
  /** Set for a file sent in parts, with its bytes for the row's text. */
  large?: boolean;
  sizeBytes?: number;
  sentBytes?: number;
  waiting?: boolean;
}

export interface InternalItem {
  view: UploadItem;
  /** Dropped once the item settles done or cancelled, or fails beyond retry; a retryable failure keeps it. */
  source: UploadSource | null;
  controller: AbortController;
  cancelled: boolean;
  cancelDeleteSent: boolean;
  attachedAfterCancel: boolean;
  /** A cancel asked during `attaching` waits here for the attach answer instead of aborting it. */
  pendingAttachCancel: boolean;
  attachCancelTimer: ReturnType<typeof setTimeout> | null;
  queued: boolean;
  running: boolean;
  bytes: ArrayBuffer | null;
  sha256: string | null;
  blobId: string | null;
  upload: UploadTarget | null;
  resumeStep: UploadStep;
  /** Set for a new version of an existing file. */
  version: VersionUpload | null;
  /** What a file sent in parts needs on top; null for a single request. */
  multipart: MultipartState | null;
}

/** The transport of one upload's requests, and the fetch for its presigned URLs. */
export interface UploadDoor {
  transport: Transport;
  external: FetchLike;
}

export interface UploadQueueDeps {
  transport: Transport;
  external: FetchLike;
  /** The door of the version routes; the two above when not given. */
  versionDoor?: UploadDoor;
  /** Called when an answer shows that what is on screen may be old. */
  onStale?: () => void;
  /** The session's upload limits, read again at every enqueue and before each start; unknown when not wired. */
  getUploadLimits?: () => UploadLimits;
  onAttached?: () => void;
  /** Called once a blob cancel lands: its reservation is released, so storage reads are stale. */
  onBlobCancelled?: () => void;
  /** Called once after a thumbnail is stored, so reads cached before the store can refresh. */
  onThumbnailStored?: () => void;
  /** How long a cancel during `attaching` waits for the attach answer before aborting (default 30 s). */
  attachCancelWaitMs?: number;
  /** How long one request that makes a new version may go unanswered (default 60 s). */
  versionAnswerLimitMs?: number;
  /** How long a refused thumbnail waits before its next try (default: Retry-After or backoff). */
  thumbnailRetryDelayMs?: (error: unknown, retriesSoFar: number) => number;
  makeThumbnail?: (source: UploadSource) => Promise<Blob | null>;
  /** Where large uploads are written down for after a reload; none without it. */
  records?: ResumeRecords;
  clock?: UploadClock;
}

/** Where one item's requests go: the version routes have their own door. */
export function doorOf(deps: UploadQueueDeps, item: InternalItem): UploadDoor {
  return item.version?.door ?? deps;
}

/** Drops the held bytes and source once an item settles: a done or cancelled row keeps neither. */
export function releasePayload(item: InternalItem): void {
  item.bytes = null;
  item.source = null;
}

export function setStatus(item: InternalItem, status: UploadStatus): void {
  item.view.status = status;
  // A settled or interrupted item keeps the step it stopped at.
  if (status !== 'interrupted' && !isSettled(status)) {
    item.view.step = status as UploadStep;
  }
}
