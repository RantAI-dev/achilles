// Short-lived hints from presence data packets, covering the server's 3 s batched participant
// updates for guests who publish no track. Each entry expires after the ttl, when the server's
// own update has certainly arrived, so a lost disconnect cannot keep a ghost on stage.

export const PRESENCE_TTL_MS = 6000;

export interface AnnouncedPresence {
  identity: string;
  userId: string;
  at: number;
}

export interface PresenceHints {
  recordJoined(identity: string, userId: string): void;
  recordLeft(identity: string): void;
  forgetAnnounced(identity: string): void;
  forgetLeft(identity: string): void;
  forget(identity: string): void;
  clear(): void;
  liveAnnounced(): AnnouncedPresence[];
  hasLeft(identity: string): boolean;
  liveLeft(): string[];
}

export function createPresenceHints(
  options: { now?: () => number; ttlMs?: number } = {}
): PresenceHints {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? PRESENCE_TTL_MS;
  const announced = new Map<string, AnnouncedPresence>();
  const left = new Map<string, number>();

  function prune(): void {
    const at = now();
    for (const [identity, entry] of announced) {
      if (at - entry.at >= ttlMs) announced.delete(identity);
    }
    for (const [identity, entryAt] of left) {
      if (at - entryAt >= ttlMs) left.delete(identity);
    }
  }

  return {
    recordJoined(identity, userId) {
      prune();
      left.delete(identity);
      announced.set(identity, { identity, userId, at: now() });
    },
    recordLeft(identity) {
      prune();
      announced.delete(identity);
      left.set(identity, now());
    },
    forgetAnnounced(identity) {
      prune();
      announced.delete(identity);
    },
    forgetLeft(identity) {
      prune();
      left.delete(identity);
    },
    forget(identity) {
      announced.delete(identity);
      left.delete(identity);
    },
    clear() {
      announced.clear();
      left.clear();
    },
    liveAnnounced() {
      prune();
      return [...announced.values()];
    },
    hasLeft(identity) {
      prune();
      return left.has(identity);
    },
    liveLeft() {
      prune();
      return [...left.keys()];
    },
  };
}
