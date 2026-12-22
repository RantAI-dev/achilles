/** The tightest spacing between two merged refreshes while uploads keep landing. */
export const REFRESH_WINDOW_MS = 2000;

/** The clock a refresh scheduler runs on; tests substitute a manual one. */
export interface RefreshClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The wall clock: `Date.now` and the platform timers. */
export const systemClock: RefreshClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Merges the list refreshes upload landings ask for, without delaying the first one:
 *
 * - the first request after an idle period runs at once;
 * - while busy, further requests share one trailing run per window at most, and a request
 *   landing after the window already elapsed runs at once;
 * - `settle()` (the queue emptied) runs a pending refresh at once and marks the scheduler
 *   idle again, so the next batch's first landing is immediate;
 * - `dispose()` runs a pending refresh at once (unless `flush` is false, for a discarded
 *   session) and clears the timer; requests landing after disposal still run at once, so an
 *   attach answering after an unmount invalidates exactly as an unmerged callback would.
 */
export class RefreshScheduler {
  private timer: unknown = null;
  private dirty = false;
  private idle = true;
  private disposed = false;
  private lastRunAt: number | null = null;

  constructor(
    private readonly run: () => void,
    private readonly clock: RefreshClock = systemClock,
    private readonly windowMs: number = REFRESH_WINDOW_MS,
  ) {}

  /** One landing (an attach or a stored thumbnail) asking for a list refresh. */
  request(): void {
    if (this.disposed) {
      this.flush();
      return;
    }
    this.dirty = true;
    if (this.timer !== null) return;
    const now = this.clock.now();
    if (this.idle || this.lastRunAt === null || now - this.lastRunAt >= this.windowMs) {
      this.idle = false;
      this.flush();
      return;
    }
    this.idle = false;
    this.schedule(this.lastRunAt + this.windowMs - now);
  }

  /** The queue emptied: a pending refresh runs now, and the next request leads again. */
  settle(): void {
    this.idle = true;
    if (this.disposed) {
      this.dirty = false;
      return;
    }
    if (this.dirty) this.flush();
  }

  /**
   * Ends the scheduler: clears the timer and, unless `flush` is false, runs a pending
   * refresh at once. A later `request()` still runs at once (see the class note).
   */
  dispose(flush = true): void {
    this.clearTimer();
    if (flush && this.dirty) this.flush();
    this.dirty = false;
    this.disposed = true;
  }

  /** Undoes `dispose()` when the owner remounts the same scheduler (a strict-mode remount). */
  activate(): void {
    this.disposed = false;
  }

  private schedule(ms: number): void {
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      if (this.dirty && !this.disposed) this.flush();
    }, Math.max(0, ms));
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private flush(): void {
    this.clearTimer();
    this.dirty = false;
    this.lastRunAt = this.clock.now();
    this.run();
  }
}
