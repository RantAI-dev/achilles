// Outgoing awareness throttling and incoming presence / comments fan-out.
import { encodeAwareness } from './frames';
import type { DocClock, PeerAwareness } from './types';

const AWARENESS_INTERVAL_MS = 100;

export class PresenceController {
  private readonly awarenessListeners = new Set<(peer: PeerAwareness) => void>();
  private readonly commentsListeners = new Set<(threadId: string | null) => void>();
  /** The last state of each connection of the present join, for a listener that comes late. */
  private readonly peers = new Map<string, PeerAwareness>();
  private desiredState: Record<string, unknown> | null = null;
  private hasPending = false;
  private timer: unknown = null;
  private lastSentAt = -Infinity;
  private syncCount = 0;

  constructor(
    private readonly clock: DocClock,
    private readonly sendFrame: (frame: Uint8Array) => void,
  ) {}

  setAwareness(state: Record<string, unknown> | null, canSend: boolean): void {
    if (state === null) {
      this.clearTimer();
      this.hasPending = false;
      this.desiredState = null;
      const frame = encodeAwareness(null);
      if (frame && canSend) {
        this.lastSentAt = this.clock.now();
        this.sendFrame(frame);
      }
      return;
    }

    const encoded = encodeAwareness(state);
    if (!encoded) return;
    this.desiredState = state;
    if (!canSend) {
      this.hasPending = false;
      this.clearTimer();
      return;
    }

    const now = this.clock.now();
    const wait = this.lastSentAt + AWARENESS_INTERVAL_MS - now;
    if (wait <= 0) {
      this.clearTimer();
      this.hasPending = false;
      this.lastSentAt = now;
      this.sendFrame(encoded);
      return;
    }

    this.hasPending = true;
    if (this.timer === null) {
      this.timer = this.clock.setTimeout(() => {
        this.timer = null;
        this.flushPending();
      }, wait);
    }
  }

  private flushPending(): void {
    if (!this.hasPending) return;
    this.hasPending = false;
    const encoded = encodeAwareness(this.desiredState);
    if (!encoded) return;
    this.lastSentAt = this.clock.now();
    this.sendFrame(encoded);
  }

  onSync(): void {
    this.syncCount += 1;
    this.clearTimer();
    this.hasPending = false;
    if (this.desiredState !== null) {
      const encoded = encodeAwareness(this.desiredState);
      if (encoded) {
        this.lastSentAt = this.clock.now();
        this.sendFrame(encoded);
      }
    }
    if (this.syncCount > 1) {
      this.emitComment(null);
    }
  }

  onDisconnect(): void {
    this.clearTimer();
    this.hasPending = false;
    // The next join tells them all again, and who left meanwhile is never told of.
    this.peers.clear();
  }

  emitAwareness(peer: PeerAwareness): void {
    if (peer.state === null) this.peers.delete(peer.connId);
    else this.peers.set(peer.connId, peer);
    for (const run of [...this.awarenessListeners]) this.tell(run, peer);
  }

  private tell(run: (peer: PeerAwareness) => void, peer: PeerAwareness): void {
    try {
      run(peer);
    } catch {
      // Isolate subscriber errors.
    }
  }

  emitComment(threadId: string | null): void {
    for (const run of [...this.commentsListeners]) {
      try {
        run(threadId);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  onAwareness(run: (peer: PeerAwareness) => void): () => void {
    this.awarenessListeners.add(run);
    for (const peer of this.peers.values()) this.tell(run, peer);
    return () => {
      this.awarenessListeners.delete(run);
    };
  }

  onComments(run: (threadId: string | null) => void): () => void {
    this.commentsListeners.add(run);
    return () => {
      this.commentsListeners.delete(run);
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  destroy(): void {
    this.clearTimer();
    this.hasPending = false;
    this.awarenessListeners.clear();
    this.commentsListeners.clear();
    this.peers.clear();
  }
}
