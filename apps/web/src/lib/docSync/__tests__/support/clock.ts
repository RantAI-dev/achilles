// Time that moves only when a test says so.
import type { DocClock } from '../../types';

export class ManualClock implements DocClock {
  time = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, { due: number; run: () => void }>();

  now = (): number => this.time;

  setTimeout = (run: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { due: this.time + Math.max(0, ms), run });
    return id;
  };

  clearTimeout = (id: unknown): void => {
    this.timers.delete(id as number);
  };

  /** When the earliest timer is due; infinity with none. */
  nextDue(): number {
    let due = Infinity;
    for (const timer of this.timers.values()) due = Math.min(due, timer.due);
    return due;
  }

  /** Runs the earliest timer that is due by now; false with none. */
  runDue(): boolean {
    let found: [number, { due: number; run: () => void }] | undefined;
    for (const entry of this.timers) {
      if (entry[1].due <= this.time && (!found || entry[1].due < found[1].due)) found = entry;
    }
    if (!found) return false;
    this.timers.delete(found[0]);
    found[1].run();
    return true;
  }
}
