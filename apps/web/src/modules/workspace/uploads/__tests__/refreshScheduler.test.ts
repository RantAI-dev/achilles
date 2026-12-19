import { describe, expect, it } from 'bun:test';
import { RefreshScheduler, type RefreshClock } from '../refreshScheduler';

/** A manual clock: time only moves when a test advances it, and due timers fire in order. */
class FakeClock implements RefreshClock {
  private t = 0;
  private nextId = 1;
  private timers: { at: number; id: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ at: this.t + ms, id, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }

  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer.id !== due.id);
      this.t = due.at;
      due.fn();
    }
    this.t = target;
  }
}

function harness(windowMs = 2000) {
  const clock = new FakeClock();
  const runs: number[] = [];
  const scheduler = new RefreshScheduler(() => runs.push(clock.now()), clock, windowMs);
  return { clock, runs, scheduler };
}

describe('RefreshScheduler', () => {
  it('runs the first request after an idle period at once', () => {
    const { runs, scheduler } = harness();
    scheduler.request();
    expect(runs).toEqual([0]);
  });

  it('merges requests inside the window into one trailing run at the window end', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    clock.advance(100);
    scheduler.request();
    clock.advance(400);
    scheduler.request();
    clock.advance(1000);
    scheduler.request();
    expect(runs).toEqual([0]);
    clock.advance(500);
    expect(runs).toEqual([0, 2000]);
  });

  it('runs at once again for a request landing after the window elapsed mid-batch', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    clock.advance(3000);
    scheduler.request();
    expect(runs).toEqual([0, 3000]);
  });

  it('settle runs a pending refresh at once, clears its timer, and idles the next request', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    clock.advance(100);
    scheduler.request();
    clock.advance(200);
    scheduler.settle();
    expect(runs).toEqual([0, 300]);
    clock.advance(5000);
    expect(runs).toEqual([0, 300]);
    // Idle again: the next batch leads at once even inside the old window.
    scheduler.request();
    expect(runs).toEqual([0, 300, 5300]);
  });

  it('settle with nothing pending runs nothing', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.settle();
    clock.advance(10000);
    expect(runs).toEqual([]);
  });

  it('dispose flushes a pending refresh at once and clears its timer', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    clock.advance(100);
    scheduler.request();
    clock.advance(200);
    scheduler.dispose();
    expect(runs).toEqual([0, 300]);
    clock.advance(10000);
    expect(runs).toEqual([0, 300]);
  });

  it('dispose(false) drops the pending refresh and its timer', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    clock.advance(100);
    scheduler.request();
    scheduler.dispose(false);
    clock.advance(10000);
    expect(runs).toEqual([0]);
  });

  it('a request landing after disposal still runs at once, every time', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    scheduler.dispose();
    clock.advance(50);
    scheduler.request();
    clock.advance(50);
    scheduler.request();
    expect(runs).toEqual([0, 50, 100]);
  });

  it('activate after dispose restores throttling (a strict-mode remount)', () => {
    const { clock, runs, scheduler } = harness();
    scheduler.request();
    scheduler.dispose();
    scheduler.activate();
    clock.advance(100);
    scheduler.request();
    expect(runs).toEqual([0]);
    clock.advance(1900);
    expect(runs).toEqual([0, 2000]);
  });
});
