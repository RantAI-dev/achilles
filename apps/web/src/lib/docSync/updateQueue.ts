// Outgoing document updates: exact bytes in order, in-flight window, pacing, and drain tracking.

export const MAX_IN_FLIGHT = 8;
const PACE_WINDOW_MS = 1000;
const BASE_FRAMES_PER_SEC = 40;
const BASE_BYTES_PER_SEC = 1.5 * 1024 * 1024;
const STUCK_SINGLE_AFTER = 3;
const STUCK_STOP_AFTER = 5;

export interface QueuedUpdate {
  readonly seq: number;
  readonly bytes: Uint8Array;
}

/** Sliding-window rate limit shared by UPDATE and AWARENESS frames. */
export class FramePacer {
  private readonly sends: { at: number; bytes: number }[] = [];
  private maxFrames = BASE_FRAMES_PER_SEC;
  private maxBytes = BASE_BYTES_PER_SEC;

  halve(): void {
    this.maxFrames = BASE_FRAMES_PER_SEC / 2;
    this.maxBytes = BASE_BYTES_PER_SEC / 2;
  }

  private prune(now: number): void {
    while (this.sends.length > 0 && now - this.sends[0].at >= PACE_WINDOW_MS) {
      this.sends.shift();
    }
  }

  /** Milliseconds to wait before a frame of `frameBytes` may leave; 0 means now. */
  waitMs(now: number, frameBytes: number): number {
    this.prune(now);
    if (frameBytes > this.maxBytes) {
      if (this.sends.length === 0) return 0;
      const last = this.sends[this.sends.length - 1];
      return Math.max(0, last.at + PACE_WINDOW_MS - now);
    }
    let usedFrames = this.sends.length;
    let usedBytes = 0;
    for (const send of this.sends) usedBytes += send.bytes;
    if (usedFrames + 1 <= this.maxFrames && usedBytes + frameBytes <= this.maxBytes) return 0;

    let i = 0;
    while (i < this.sends.length) {
      const expireAt = this.sends[i].at;
      while (i < this.sends.length && this.sends[i].at === expireAt) {
        usedFrames -= 1;
        usedBytes -= this.sends[i].bytes;
        i += 1;
      }
      if (usedFrames + 1 <= this.maxFrames && usedBytes + frameBytes <= this.maxBytes) {
        return Math.max(0, expireAt + PACE_WINDOW_MS - now);
      }
    }
    return PACE_WINDOW_MS;
  }

  record(now: number, frameBytes: number): void {
    this.prune(now);
    this.sends.push({ at: now, bytes: frameBytes });
  }
}

/**
 * Holds unsent and unacknowledged updates. An entry leaves this queue in only two places: `ack()`
 * after the server commits it, or `takeAll()` when its copy is replaced.
 */
export class UpdateQueue {
  private entries: QueuedUpdate[] = [];
  private nextSeq = 1;
  private inFlightCount = 0;
  private drainRemaining = 0;
  private stuckFrontSeq: number | null = null;
  private stuckCount = 0;
  private singleInFlight = false;

  get size(): number {
    return this.entries.length;
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  get draining(): boolean {
    return this.drainRemaining > 0;
  }

  all(): readonly QueuedUpdate[] {
    return this.entries;
  }

  enqueue(bytes: Uint8Array): void {
    this.entries.push({ seq: this.nextSeq++, bytes: bytes.slice() });
  }

  /** Marks how many queued entries must be acknowledged before applying the SYNC diff. */
  beginSync(): boolean {
    this.inFlightCount = 0;
    this.drainRemaining = this.entries.length;
    return this.drainRemaining > 0;
  }

  nextToSend(): QueuedUpdate | null {
    const cap = this.singleInFlight ? 1 : MAX_IN_FLIGHT;
    if (this.inFlightCount >= cap || this.inFlightCount >= this.entries.length) return null;
    return this.entries[this.inFlightCount];
  }

  markSent(): void {
    this.inFlightCount += 1;
  }

  /** Removes the oldest in-flight entry. Returns false if nothing was in flight. */
  ack(): boolean {
    if (this.inFlightCount === 0 || this.entries.length === 0) return false;
    this.entries.shift();
    this.inFlightCount -= 1;
    if (this.drainRemaining > 0) this.drainRemaining -= 1;
    this.stuckFrontSeq = null;
    this.stuckCount = 0;
    this.singleInFlight = false;
    return true;
  }

  /** Records a retry-class end of the socket and reports whether the session must stop. */
  onRetryEnd(): { stop: boolean } {
    const sentFront = this.inFlightCount > 0 && this.entries.length > 0;
    const frontSeq = this.entries[0]?.seq ?? null;
    this.inFlightCount = 0;
    this.drainRemaining = 0;
    if (!sentFront || frontSeq === null) return { stop: false };
    if (this.stuckFrontSeq === frontSeq) {
      this.stuckCount += 1;
    } else {
      this.stuckFrontSeq = frontSeq;
      this.stuckCount = 1;
    }
    if (this.stuckCount >= STUCK_SINGLE_AFTER) this.singleInFlight = true;
    return { stop: this.stuckCount >= STUCK_STOP_AFTER };
  }

  resetConnection(): void {
    this.inFlightCount = 0;
    this.drainRemaining = 0;
  }

  resetStuck(): void {
    this.stuckFrontSeq = null;
    this.stuckCount = 0;
    this.singleInFlight = false;
  }

  /** Returns entries taken for a copy that turned out to be current, in front of any made since. */
  putBack(entries: readonly QueuedUpdate[]): void {
    this.entries = [...entries, ...this.entries];
  }

  /** Removes all entries so the caller can move them into recovery. */
  takeAll(): QueuedUpdate[] {
    const out = this.entries;
    this.entries = [];
    this.inFlightCount = 0;
    this.drainRemaining = 0;
    this.stuckFrontSeq = null;
    this.stuckCount = 0;
    this.singleInFlight = false;
    return out;
  }
}
