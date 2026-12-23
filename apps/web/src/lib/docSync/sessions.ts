// The open documents of this tab. A screen holds a session only while it shows it.
import { createDocSession, type TrackedDocSession } from './session';
import type { DocOpenOptions, DocSession, DocSyncDeps, RecoveryCopy, UnsentTextStore } from './types';

export interface UnsentDocument {
  assetId: string;
  title: string;
  unsent: number;
  recovery: RecoveryCopy | null;
}

export interface DocSessions {
  open(
    userId: string,
    assetId: string,
    title: string,
    options?: DocOpenOptions,
  ): { session: DocSession; release(): void };
  unsent(): UnsentDocument[];
  subscribe(run: () => void): () => void;
  /** Something is unsent or a recovery is open. */
  needsLeaveQuestion(): boolean;
  /** Every such text is in the store. */
  allStored(): boolean;
  destroyAll(): void;
}

const CLOSE_GRACE_MS = 250;

interface Entry {
  readonly assetId: string;
  readonly title: string;
  readonly session: TrackedDocSession;
  refs: number;
  closeTimer: unknown;
  unsub: () => void;
}

function sameUnsentList(a: UnsentDocument[], b: UnsentDocument[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].assetId !== b[i].assetId ||
      a[i].title !== b[i].title ||
      a[i].unsent !== b[i].unsent ||
      a[i].recovery !== b[i].recovery
    ) {
      return false;
    }
  }
  return true;
}

export function createDocSessions(deps: DocSyncDeps): DocSessions {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let currentUserId: string | null = null;
  let lastUnsent: UnsentDocument[] = [];
  let lastAllStored = true;

  function computeUnsent(): UnsentDocument[] {
    const out: UnsentDocument[] = [];
    for (const entry of entries.values()) {
      const shot = entry.session.getSnapshot();
      if (shot.unsent > 0 || shot.recovery !== null) {
        out.push({
          assetId: entry.assetId,
          title: entry.title,
          unsent: shot.unsent,
          recovery: shot.recovery,
        });
      }
    }
    return out;
  }

  function computeAllStored(): boolean {
    for (const entry of entries.values()) {
      const shot = entry.session.getSnapshot();
      if ((shot.unsent > 0 || shot.recovery !== null) && !entry.session.textStored()) {
        return false;
      }
    }
    return true;
  }

  function notifyIfChanged(): void {
    const nextUnsent = computeUnsent();
    const nextAllStored = computeAllStored();
    const changed = !sameUnsentList(lastUnsent, nextUnsent) || lastAllStored !== nextAllStored;
    if (!changed) return;
    lastUnsent = nextUnsent;
    lastAllStored = nextAllStored;
    for (const run of [...listeners]) {
      try {
        run();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  function canClose(entry: Entry): boolean {
    const shot = entry.session.getSnapshot();
    // Who reads on live would stay in the list of people of a document they have left.
    const told = shot.notice === null || (shot.notice.kind === 'accessLost' && shot.phase === 'live');
    return entry.refs === 0 && shot.unsent === 0 && shot.recovery === null && told;
  }

  function cancelClose(entry: Entry): void {
    if (entry.closeTimer !== null) {
      deps.clock.clearTimeout(entry.closeTimer);
      entry.closeTimer = null;
    }
  }

  /** An entry dropped by a change of person or `destroyAll` must not reach the one listed after it. */
  const listed = (entry: Entry): boolean => entries.get(entry.assetId) === entry;

  function maybeScheduleClose(entry: Entry): void {
    if (!listed(entry)) return;
    if (!canClose(entry)) {
      cancelClose(entry);
      return;
    }
    if (entry.closeTimer !== null) return;
    entry.closeTimer = deps.clock.setTimeout(() => {
      entry.closeTimer = null;
      if (!listed(entry) || !canClose(entry)) return;
      entries.delete(entry.assetId);
      entry.unsub();
      entry.session.destroy();
      notifyIfChanged();
    }, CLOSE_GRACE_MS);
  }

  /** A write to the store can change `allStored()` while no snapshot changes. */
  function watchedStore(): UnsentTextStore {
    const inner = deps.unsentText;
    return {
      save(text) {
        const stored = inner.save(text);
        // The session reads the answer after this returns.
        queueMicrotask(notifyIfChanged);
        return stored;
      },
      remove: (userId, assetId) => inner.remove(userId, assetId),
      list: (userId) => inner.list(userId),
      discard: (entry) => inner.discard(entry),
      removeOthers: (userId) => inner.removeOthers(userId),
    };
  }

  /** Ends every session. The subscribers are told by the caller, once all of its change is done. */
  function dropAll(): void {
    const all = [...entries.values()];
    // Emptied first: nobody who asks after a failure may meet the sessions of the person before.
    entries.clear();
    for (const entry of all) {
      // Each on its own: a session left alive would go on writing its text.
      try {
        cancelClose(entry);
        entry.unsub();
        entry.session.destroy();
      } catch {
        // The others are ended all the same.
      }
    }
  }

  function destroyAll(): void {
    dropAll();
    notifyIfChanged();
  }

  return {
    open(userId: string, assetId: string, title: string, options?: DocOpenOptions) {
      const changed = currentUserId !== userId;
      if (changed) {
        if (currentUserId !== null) dropAll();
        currentUserId = userId;
        deps.unsentText.removeOthers(userId);
      }

      let entry = entries.get(assetId);
      if (entry) {
        cancelClose(entry);
        entry.refs += 1;
      } else {
        const trackedDeps: DocSyncDeps = { ...deps, unsentText: watchedStore() };
        const session = createDocSession({ assetId, title, userId, deps: trackedDeps, touched: options?.touched });
        const created: Entry = { assetId, title, session, refs: 1, closeTimer: null, unsub: () => {} };
        created.unsub = session.subscribe(() => {
          maybeScheduleClose(created);
          notifyIfChanged();
        });
        entries.set(assetId, created);
        entry = created;
      }

      const bound = entry;
      // Only now: a subscriber that opens for another person finds this change done, and `bound` is ours.
      if (changed) notifyIfChanged();
      let released = false;
      return {
        session: bound.session,
        release() {
          if (released) return;
          released = true;
          bound.refs = Math.max(0, bound.refs - 1);
          maybeScheduleClose(bound);
        },
      };
    },

    unsent() {
      return computeUnsent();
    },

    subscribe(run: () => void) {
      listeners.add(run);
      return () => {
        listeners.delete(run);
      };
    },

    needsLeaveQuestion() {
      return computeUnsent().length > 0;
    },

    allStored() {
      return computeAllStored();
    },

    destroyAll,
  };
}
