// What a reload needs to go on with a large upload: one sessionStorage record per upload, and a
// lock that says a tab still owns it. Storage may throw or be full; the upload then goes on without.
import { registerStoreReset } from '../../../store/resetRegistry';

export interface ResumeRecord {
  blobId: string;
  name: string;
  size: number;
  lastModified: number | null;
  spaceId: string | null;
  partSizeBytes: number;
  /** SHA-256 of each part, written before the part is sent. */
  digests: Record<number, string>;
  startedAt: number;
}

export interface ResumeRecords {
  list(): ResumeRecord[];
  write(record: ResumeRecord): void;
  remove(blobId: string): void;
  clear(): void;
}

const PREFIX = 'achilles:drive-upload:';

function keysUnder(prefix: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function isRecord(value: unknown): value is ResumeRecord {
  const record = value as Partial<ResumeRecord> | null;
  return (
    typeof record?.blobId === 'string' &&
    typeof record.name === 'string' &&
    typeof record.size === 'number' &&
    typeof record.startedAt === 'number' &&
    typeof record.digests === 'object'
  );
}

function quietly(change: () => void): void {
  try {
    change();
  } catch {
    // No storage: the upload goes on, it only cannot resume after a reload.
  }
}

export function sessionResumeRecords(userId: string, orgId: string): ResumeRecords {
  const prefix = `${PREFIX}${userId}:${orgId}:`;
  return {
    list() {
      const records: ResumeRecord[] = [];
      quietly(() => {
        for (const key of keysUnder(prefix)) {
          quietly(() => {
            const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
            if (isRecord(value)) records.push(value);
          });
        }
      });
      return records;
    },
    write: (record) => quietly(() => sessionStorage.setItem(prefix + record.blobId, JSON.stringify(record))),
    remove: (blobId) => quietly(() => sessionStorage.removeItem(prefix + blobId)),
    clear: () => quietly(() => keysUnder(prefix).forEach((key) => sessionStorage.removeItem(key))),
  };
}

// Sign-out and a switch of person or organization forget every upload of this tab.
registerStoreReset(() => {
  quietly(() => keysUnder(PREFIX).forEach((key) => sessionStorage.removeItem(key)));
});

/**
 * Takes the lock of one upload, so a duplicated tab (which copies sessionStorage) leaves it
 * alone. Answers the release, or null when another tab holds it. Without the Locks API, no lock.
 */
export function claimUpload(blobId: string): Promise<(() => void) | null> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    locks
      .request(`achilles-drive-upload:${blobId}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(release));
      })
      .catch(() => resolve(() => {}));
  });
}
