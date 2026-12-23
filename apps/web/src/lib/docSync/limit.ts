// State machine distinguishing the two meanings of close code 4429 on a document socket.

export const PROBE_HOLD_HELLO_MS = 2000;
export const LIMITED_LIVE_MIN_DELAY_MS = 2000;
const PROBE_WAIT_MIN_MS = 1000;
const PROBE_WAIT_SPAN_MS = 1000;
const LIVE_GRACE_MS = 90_000;
const GRACE_PROBE_MIN_MS = 5000;
const GRACE_PROBE_SPAN_MS = 5000;
const PAUSED_PROBE_MIN_MS = 20_000;
const PAUSED_PROBE_SPAN_MS = 20_000;
const PEER_CLOSE_MAX_MS = 1000;
const REFUSED_JOIN_RETRY_MS = 5 * 60_000;

export type LimitOutcome =
  | { action: 'retry'; delayMs: number }
  | { action: 'grace'; delayMs: number }
  | { action: 'documentLimit'; delayMs: number }
  | { action: 'temporarilyUnavailable'; delayMs: number };

export class LimitState {
  private nextIsProbe = false;
  private currentIsProbe = false;
  private helloSent = false;
  private lostLiveAt: number | null = null;
  private pausedForLimit = false;

  get isPausedForDocumentLimit(): boolean {
    return this.pausedForLimit;
  }

  beginAttempt(): { isProbe: boolean; holdHelloMs: number } {
    this.currentIsProbe = this.nextIsProbe;
    this.helloSent = false;
    return {
      isProbe: this.currentIsProbe,
      holdHelloMs: this.currentIsProbe ? PROBE_HOLD_HELLO_MS : 0,
    };
  }

  markHelloSent(): void {
    this.helloSent = true;
  }

  onLiveLost(now: number): void {
    if (this.lostLiveAt === null) this.lostLiveAt = now;
  }

  onSync(): void {
    this.nextIsProbe = false;
    this.currentIsProbe = false;
    this.helloSent = false;
    this.lostLiveAt = null;
    this.pausedForLimit = false;
  }

  onLimitedBeforeSync(now: number, wasEverLive: boolean, random: () => number): LimitOutcome {
    if (!this.currentIsProbe) {
      this.nextIsProbe = true;
      this.pausedForLimit = false;
      return {
        action: 'retry',
        delayMs: PROBE_WAIT_MIN_MS + Math.round(random() * PROBE_WAIT_SPAN_MS),
      };
    }
    if (!this.helloSent) {
      this.nextIsProbe = true;
      if (wasEverLive && this.lostLiveAt !== null && now - this.lostLiveAt < LIVE_GRACE_MS) {
        this.pausedForLimit = false;
        return {
          action: 'grace',
          delayMs: GRACE_PROBE_MIN_MS + Math.round(random() * GRACE_PROBE_SPAN_MS),
        };
      }
      this.pausedForLimit = true;
      return {
        action: 'documentLimit',
        delayMs: PAUSED_PROBE_MIN_MS + Math.round(random() * PAUSED_PROBE_SPAN_MS),
      };
    }
    // Probe failed after HELLO was sent: join refusal, not the per-person document cap.
    this.nextIsProbe = false;
    this.pausedForLimit = false;
    return {
      action: 'temporarilyUnavailable',
      delayMs: REFUSED_JOIN_RETRY_MS,
    };
  }

  peerClosedDelay(random: () => number): number {
    return Math.round(random() * PEER_CLOSE_MAX_MS);
  }

  reset(): void {
    this.nextIsProbe = false;
    this.currentIsProbe = false;
    this.helloSent = false;
    this.lostLiveAt = null;
    this.pausedForLimit = false;
  }
}
