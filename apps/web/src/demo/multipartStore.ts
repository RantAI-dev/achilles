// Door 1's uploads in parts: the records beside the blob store. Parts stay `Blob`s, so a large
// file stays on the person's disk instead of filling the tab.
import type { MultipartUploadState } from '../api/clients/multipartUploads';
import type { DemoStore } from './store';

export const MAX_MULTIPART_BYTES = 1_073_741_824;
export const PART_SIZE_BYTES = 8_388_608;
export const UPLOAD_LIFETIME_MS = 24 * 3600 * 1000;
export const PART_URL_TTL_MS = 900 * 1000;
export const MAX_OPEN_UPLOADS = 20;

export interface DemoUploadPart {
  blob: Blob;
  sha256: string;
  etag: string;
}

export interface DemoMultipartUpload {
  blobId: string;
  orgId: string;
  userId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  state: MultipartUploadState;
  createdAtMs: number;
  expiresAtMs: number;
  parts: Map<number, DemoUploadPart>;
  /** When a failed or aborted upload stops answering at all; null in every other state. */
  goneAtMs: number | null;
}

export interface PartTokenRecord {
  blobId: string;
  partNumber: number;
  expiresAtMs: number;
}

export class MultipartStore {
  uploads = new Map<string, DemoMultipartUpload>();
  partTokens = new Map<string, PartTokenRecord>();
  /** The pending step of each background check. */
  timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** A final check in flight, so two callers never run it twice. */
  checks = new Map<string, Promise<void>>();
  /** How long each step of the check takes on the wall clock. */
  stepMs = 400;

  // Test controls, like `orgQuotaBytes`: no screen sets them.
  /** The next part PUT fails as a lost connection does. */
  refuseNextPart = false;
  /** The next background check ends in `failed`. */
  failNextCheck = false;

  /** Every part URL issued so far stops working, as R2's do after 15 minutes. */
  expirePartUrls(): void {
    for (const token of this.partTokens.values()) token.expiresAtMs = 0;
  }

  partCount(upload: DemoMultipartUpload): number {
    return Math.ceil(upload.sizeBytes / PART_SIZE_BYTES);
  }

  /** Every part is 8 MiB but the last, which is what remains. */
  partSize(upload: DemoMultipartUpload, partNumber: number): number {
    return Math.min(PART_SIZE_BYTES, upload.sizeBytes - (partNumber - 1) * PART_SIZE_BYTES);
  }

  /** Uploads of one person that still hold a slot: `open` and not past their 24 hours. */
  openCount(orgId: string, userId: string): number {
    const now = Date.now();
    let count = 0;
    for (const upload of this.uploads.values()) {
      if (upload.orgId === orgId && upload.userId === userId && upload.state === 'open' && upload.expiresAtMs > now) {
        count += 1;
      }
    }
    return count;
  }

  dropPartTokens(blobId: string): void {
    for (const [token, record] of this.partTokens) {
      if (record.blobId === blobId) this.partTokens.delete(token);
    }
  }

  reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.checks.clear();
    this.uploads.clear();
    this.partTokens.clear();
    this.refuseNextPart = false;
    this.failNextCheck = false;
  }
}

/**
 * The upload, or none once a `failed` or `aborted` one has answered for its 24 hours: it and its
 * blob are swept then.
 */
export function findUpload(store: DemoStore, blobId: string): DemoMultipartUpload | undefined {
  const { multipart } = store.workspaceFiles;
  const upload = multipart.uploads.get(blobId);
  if (upload && upload.goneAtMs !== null && upload.goneAtMs <= Date.now()) {
    multipart.uploads.delete(blobId);
    store.chat.blobs.delete(blobId);
    return undefined;
  }
  return upload;
}

/** Ends an upload that will never be `ready`: parts, URLs and reservation go, the answer stays 24 hours. */
export function closeUpload(store: DemoStore, upload: DemoMultipartUpload, state: 'failed' | 'aborted'): void {
  upload.state = state;
  upload.goneAtMs = Date.now() + UPLOAD_LIFETIME_MS;
  upload.parts.clear();
  store.workspaceFiles.multipart.dropPartTokens(upload.blobId);
  store.workspaceFiles.reservations.delete(upload.blobId);
}
