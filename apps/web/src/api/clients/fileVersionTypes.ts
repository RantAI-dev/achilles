// The wire types of a Drive file's version history. Written by hand until the server's OpenAPI
// document names these routes; a later change swaps them for generated aliases here, in one place.
import type { components } from '../schema.gen';

export type AssetResponse = components['schemas']['AssetResponse'];
export type CreateBlobResponse = components['schemas']['CreateBlobResponse'];
export type FileDownloadResponse = components['schemas']['FileDownloadResponse'];

export interface FileVersionAuthor {
  id: string;
  displayName: string;
}

export interface FileVersion {
  id: string;
  /** From 1. */
  versionNumber: number;
  filename: string;
  contentType: string;
  sizeBytes: number;
  hasThumbnail: boolean;
  isPinned: boolean;
  isCurrent: boolean;
  /** The number it was restored from. */
  restoredFromVersion: number | null;
  /** Null when the account is gone. */
  createdBy: FileVersionAuthor | null;
  createdAt: string;
  /** Null for the current version. */
  supersededAt: string | null;
  /** When the age rule may delete it; null for the current one, a pinned one, and one without `supersededAt`. */
  keptUntil: string | null;
}

export interface FileVersionResult {
  asset: AssetResponse;
  version: FileVersion;
}

export interface FileVersionPage {
  data: FileVersion[];
  nextCursor: string | null;
  pinnedCount: number;
  pinLimit: number;
}

export interface FileVersionPin {
  version: FileVersion;
  pinnedCount: number;
  pinLimit: number;
}

export interface FileVersionUploadRequest {
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}
