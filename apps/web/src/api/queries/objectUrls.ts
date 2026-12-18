// Object URLs shared by every component that shows the same URL. The last holder to let go revokes it,
// so no blob stays reachable after its last view. A URL can also be kept for a grace period after its
// last holder, so a holder that comes back within the grace reuses it without fetching again.

interface Entry {
  holders: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();

/**
 * An object URL for media bytes. Refuses any type that is not `image/*`, `video/*` or `audio/*`: a `blob:` URL
 * runs on the app's own origin, so only media may get one.
 */
export function createMediaObjectUrl(bytes: Blob, contentType: string): string {
  if (!/^(image|video|audio)\//.test(contentType)) {
    throw new Error(`Refusing an object URL for ${contentType}.`);
  }
  return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}

export interface HoldObjectUrlOptions {
  /** Milliseconds to keep the URL after the last holder lets go. Default 0: revoke at once. */
  graceMs?: number;
  /** Runs once the URL is revoked, for example to drop the query that cached it. */
  onRevoked?: () => void;
}

/** Adds one holder of `url`. The returned function releases this holder; it is safe to call twice. */
export function holdObjectUrl(url: string, options: HoldObjectUrlOptions = {}): () => void {
  let entry = entries.get(url);
  if (!entry) {
    entry = { holders: 0, timer: null };
    entries.set(url, entry);
  }
  entry.holders += 1;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  const held = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.holders -= 1;
    if (held.holders > 0) return;
    if (options.graceMs && options.graceMs > 0) {
      held.timer = setTimeout(() => {
        held.timer = null;
        if (held.holders === 0) revoke(url, options.onRevoked);
      }, options.graceMs);
    } else {
      revoke(url, options.onRevoked);
    }
  };
}

function revoke(url: string, onRevoked?: () => void): void {
  const entry = entries.get(url);
  if (!entry || entry.holders > 0) return;
  if (entry.timer !== null) clearTimeout(entry.timer);
  entries.delete(url);
  URL.revokeObjectURL(url);
  onRevoked?.();
}

/** Revokes every held object URL and forgets its holders; the store reset runs this on logout and persona switch. */
export function resetObjectUrlRefCounts(): void {
  for (const [url, entry] of entries) {
    if (entry.timer) clearTimeout(entry.timer);
    URL.revokeObjectURL(url);
  }
  entries.clear();
}
