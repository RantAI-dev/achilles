// The one thing a session will do next to go on. A step that comes due while the page cannot take it
// is kept until the page says it can, so going offline at any moment loses nothing.
import type { DocClock } from './types';

export interface PendingStep {
  readonly run: () => void;
  readonly dueAt: number;
  /** The server asked for this much wait: nothing but the person brings the step before it. */
  readonly floorAt: number;
}

export class NextStep {
  private step: PendingStep | null = null;
  private timer: unknown = null;
  private closed = false;

  constructor(
    private readonly clock: DocClock,
    private readonly online: () => boolean,
  ) {}

  get pending(): PendingStep | null {
    return this.step;
  }

  after(delayMs: number, run: () => void, floorMs = 0): void {
    this.clear();
    if (this.closed) return;
    const delay = Math.max(0, delayMs);
    const now = this.clock.now();
    this.step = { run, dueAt: now + delay, floorAt: now + Math.max(0, floorMs) };
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      if (this.online()) this.run();
    }, delay);
  }

  /** Waits for the page: going online or becoming visible runs it. */
  park(run: () => void): void {
    this.clear();
    if (this.closed) return;
    this.step = { run, dueAt: Infinity, floorAt: 0 };
  }

  /** The page can go on again: the step runs now, unless a wait the server asked for is not over. */
  hurry(): void {
    if (this.step && this.clock.now() >= this.step.floorAt) this.run();
  }

  /** Puts `run` in the place of a later step, never before the server's wait is over. */
  sooner(delayMs: number, run: () => void): void {
    const at = this.clock.now() + delayMs;
    if (this.step && (at >= this.step.dueAt || at < this.step.floorAt)) return;
    this.after(delayMs, run);
  }

  /** For good: whatever is asked for afterwards is dropped. */
  close(): void {
    this.closed = true;
    this.clear();
  }

  private run(): void {
    const step = this.step;
    this.clear();
    step?.run();
  }

  clear(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.step = null;
  }
}
