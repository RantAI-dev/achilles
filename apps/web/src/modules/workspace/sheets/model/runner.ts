// Runs actions one after another. A small one is done when the call returns; a very large one gives
// the page time to draw between its transactions.
import type { ActionResult, ActionReturn, Refusal, SheetModelOptions } from './types';

/** A run that yields between its transactions, only when another one follows. */
export interface Run {
  /** How much `steps` will count to. */
  total: number;
  large: boolean;
  steps: Generator<number, Refusal | void>;
  result: ActionResult;
  /** Why the rest may not be written, asked after each pause. */
  halt?(): Refusal | null;
  /** Called when the run ends, also when the rest is dropped. */
  end(): void;
}

/** The result of a run whose steps came to their end, or stopped for a reason. */
const ended = (run: Run, reason: Refusal | void): ActionResult => (reason ? { dropped: true, reason } : run.result);

export class Runner {
  private readonly waiting: (() => void)[] = [];
  private busy = false;
  gone = false;

  constructor(private readonly options: SheetModelOptions) {}

  /**
   * `start` checks the document as it is then, and gives what to run or why not to. A call made
   * while another runs, also from a listener, waits until that one has ended.
   */
  submit(start: () => Run | ActionResult): ActionReturn {
    const barred = this.barred();
    if (barred) return barred;
    if (!this.busy) return this.execute(start);
    return new Promise<ActionResult>((resolve, reject) => {
      this.waiting.push(() => {
        try {
          resolve(this.execute(start));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    // Busy until the next one starts, so that no other call gets in between.
    if (next) queueMicrotask(next);
    else this.busy = false;
  }

  private barred(): ActionResult | null {
    if (this.gone) return { dropped: true };
    return this.options.editable() ? null : { readOnly: true };
  }

  private execute(start: () => Run | ActionResult): ActionReturn {
    this.busy = true;
    let paced = false;
    try {
      const barred = this.barred();
      if (barred) return barred;
      const run = start();
      if (!('steps' in run)) return run;
      if (run.large) {
        paced = true;
        return this.pace(run).finally(() => this.release());
      }
      try {
        for (;;) {
          const next = run.steps.next();
          if (next.done) return ended(run, next.value);
          if (this.barred()) return { dropped: true };
        }
      } finally {
        run.end();
      }
    } finally {
      if (!paced) this.release();
    }
  }

  private async pace(run: Run): Promise<ActionResult> {
    const pause = this.options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve)));
    try {
      let next = run.steps.next();
      for (; !next.done; next = run.steps.next()) {
        this.options.onProgress?.(next.value, run.total);
        await pause();
        if (this.barred()) return { dropped: true };
        const reason = run.halt?.();
        if (reason) return { dropped: true, reason };
      }
      if (!next.value) this.options.onProgress?.(run.total, run.total);
      return ended(run, next.value);
    } finally {
      run.end();
    }
  }
}
