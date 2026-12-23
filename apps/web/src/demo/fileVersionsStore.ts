// The demo's file version rows (the server's `workspace_file_versions`). The current version of each
// file sits apart from the superseded ones, so a reader of "the file's content" cannot pick up an old one.

/** At most this many versions of one file may be pinned. */
export const PIN_LIMIT = 200;
/** How many unpinned old versions of one file stay. */
export const UNPINNED_OLD_LIMIT = 100;
const AGE_MS = 30 * 24 * 60 * 60 * 1000;
const UNPIN_GRACE_MS = 24 * 60 * 60 * 1000;

/** One version of one Drive file: its bytes blob, its thumbnail blob and its history facts. */
export interface FileVersionRecord {
  id: string;
  orgId: string;
  assetId: string;
  versionNumber: number;
  /** An older version's blob when the uploaded bytes were the same as its bytes. */
  blobId: string;
  thumbnailBlobId: string | null;
  /** Served by every download of this version; a shared blob's own name may differ. */
  filename: string;
  createdBy: string;
  createdAt: string;
  supersededAt: string | null;
  isPinned: boolean;
  unpinnedAt: string | null;
  restoredFromVersion: number | null;
  /** The blob the upload named, which is how a repeated request finds its version. Null for a restore or a copy. */
  uploadedBlobId: string | null;
}

/** The history facts of a version nobody has touched yet. */
export const NEW_VERSION_FACTS = {
  supersededAt: null,
  isPinned: false,
  unpinnedAt: null,
  restoredFromVersion: null,
} as const;

/** When the age rule may delete a version: null for the current one, a pinned one and one never superseded. */
export function keptUntilMs(version: FileVersionRecord): number | null {
  if (version.isPinned || version.supersededAt === null) return null;
  const aged = Date.parse(version.supersededAt) + AGE_MS;
  return version.unpinnedAt === null ? aged : Math.max(aged, Date.parse(version.unpinnedAt) + UNPIN_GRACE_MS);
}

export class FileVersionsStore {
  /** Each file's current version, by asset id. */
  readonly current = new Map<string, FileVersionRecord>();
  /** Superseded versions by asset id, oldest first. */
  readonly past = new Map<string, FileVersionRecord[]>();

  reset(): void {
    this.current.clear();
    this.past.clear();
  }

  /** Every version of every file. */
  *all(): IterableIterator<FileVersionRecord> {
    yield* this.current.values();
    for (const rows of this.past.values()) yield* rows;
  }

  /** One file's versions, newest first. */
  of(assetId: string): FileVersionRecord[] {
    const current = this.current.get(assetId);
    const old = [...(this.past.get(assetId) ?? [])].reverse();
    return current ? [current, ...old] : old;
  }

  find(assetId: string, versionId: string): FileVersionRecord | undefined {
    return this.of(assetId).find((version) => version.id === versionId);
  }

  /** Makes `next` the file's current version; the one before it is superseded at the same instant. */
  push(next: FileVersionRecord): void {
    const previous = this.current.get(next.assetId);
    if (previous) {
      previous.supersededAt = next.createdAt;
      this.past.set(next.assetId, [...(this.past.get(next.assetId) ?? []), previous]);
    }
    this.current.set(next.assetId, next);
  }

  drop(assetId: string): void {
    this.current.delete(assetId);
    this.past.delete(assetId);
  }

  /**
   * Deletes and answers the old versions of one file that the retention rule no longer keeps: aged
   * out, or older than the newest unpinned ones that may stay. A pinned version stays, and so does
   * one unpinned within the grace time.
   */
  prune(assetId: string, nowMs: number): FileVersionRecord[] {
    const old = this.past.get(assetId);
    if (!old) return [];
    const removed = new Set<FileVersionRecord>();
    let unpinned = 0;
    for (let index = old.length - 1; index >= 0; index -= 1) {
      const version = old[index];
      if (version.isPinned) continue;
      unpinned += 1;
      if (version.unpinnedAt !== null && Date.parse(version.unpinnedAt) + UNPIN_GRACE_MS > nowMs) continue;
      const until = keptUntilMs(version);
      if (unpinned > UNPINNED_OLD_LIMIT || (until !== null && until <= nowMs)) removed.add(version);
    }
    if (removed.size > 0) this.past.set(assetId, old.filter((version) => !removed.has(version)));
    return [...removed];
  }
}
