// Runs actions one after another. A small one is done when the call returns; a very large one gives
// the page time to draw between its transactions.
import type { ActionResult, ActionReturn, SheetModelOptions } from './types';

/** A run that yields after each of its transactions. */
export interface Run {
  /** How much `steps` will count to. */
  total: number;
  large: boolean;
  steps: Generator<number, void>;
  result: ActionResult;
  /** Called when the run ends, also when the rest is dropped. */
  end(): void;
}

export class Runner {
  private tail: Promise<unknown> | null = null;
  gone = false;

  constructor(private readonly options: SheetModelOptions) {}

  /** `start` checks the document as it is then, and gives what to run or why not to. */
  submit(start: () => Run | ActionResult): ActionReturn {
    const barred = this.barred();
    if (barred) return barred;
    if (this.tail) return this.follow(this.tail.then(() => this.execute(start)));
    const result = this.execute(start);
    return result instanceof Promise ? this.follow(result) : result;
  }

  private follow(result: Promise<ActionResult>): Promise<ActionResult> {
    const settled: Promise<unknown> = result.catch(() => undefined).then(() => {
      if (this.tail === settled) this.tail = null;
    });
    this.tail = settled;
    return result;
  }

  private barred(): ActionResult | null {
    if (this.gone) return { dropped: true };
    return this.options.editable() ? null : { readOnly: true };
  }

  private execute(start: () => Run | ActionResult): ActionReturn {
    const barred = this.barred();
    if (barred) return barred;
    const run = start();
    if (!('steps' in run)) return run;
    if (run.large) return this.pace(run);
    try {
      while (!run.steps.next().done);
    } finally {
      run.end();
    }
    return run.result;
  }

  private async pace(run: Run): Promise<ActionResult> {
    const pause = this.options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve)));
    try {
      for (let next = run.steps.next(); !next.done; next = run.steps.next()) {
        this.options.onProgress?.(next.value, run.total);
        await pause();
        const barred = this.barred();
        if (barred) return { dropped: true };
      }
      this.options.onProgress?.(run.total, run.total);
      return run.result;
    } finally {
      run.end();
    }
  }
}
