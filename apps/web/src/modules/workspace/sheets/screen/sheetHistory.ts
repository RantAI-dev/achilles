/**
 * Undo and redo over the model's history. The model makes one step of each action, so a value and
 * the format it brought are two; they are noted here and taken back together.
 */
import type { ActionReturn, ActionResult, RawChange, SheetModel, StoredCell } from '../model/types';

/** A value and a number format written to one cell by one edit. */
export interface Pair {
  sheet: string;
  key: string;
  before: StoredCell | null;
  style: string | null;
}

interface Step {
  pair?: Pair;
}

export class SheetHistory {
  private done: Step[] = [];
  private undone: Step[] = [];

  constructor(private readonly model: SheetModel) {}

  private watch(run: () => ActionReturn, seen: (changes: RawChange[]) => void, after: (result: ActionResult) => void): ActionReturn {
    const off = this.model.subscribe((changes, origin) => {
      if (origin === 'mine') seen(changes);
    });
    const end = (result: ActionResult) => {
      off();
      after(result);
      return result;
    };
    const result = run();
    return result instanceof Promise ? result.then(end) : end(result);
  }

  private note(run: () => ActionReturn, step: Step): ActionReturn {
    let wrote = false;
    return this.watch(
      run,
      () => (wrote = true),
      () => {
        if (!wrote) return;
        this.done.push(step);
        this.undone = [];
      },
    );
  }

  record(run: () => ActionReturn): ActionReturn {
    return this.note(run, {});
  }

  /** Writes the format of one cell and then its value, to be undone as one. */
  recordFormatted(sheet: string, key: string, format: () => ActionReturn, value: () => ActionReturn): ActionReturn {
    const cells = () => this.model.raw.sheets.get(sheet)?.cells.get(key) ?? null;
    const style = () => this.model.raw.sheets.get(sheet)?.cellStyles.get(key) ?? null;
    const before = cells();
    const styled = style();
    const then = (result: ActionReturn, next: (result: ActionResult) => ActionReturn): ActionReturn =>
      result instanceof Promise ? result.then(next) : next(result);
    return then(this.note(format, {}), (first) => {
      if (!('done' in first)) return first;
      const steps = this.done.length;
      return then(this.note(value, {}), (second) => {
        // Only when both wrote is there a second step to take along.
        if ('done' in second && this.done.length > steps && style() !== styled) {
          this.done.splice(this.done.length - 2, 2, { pair: { sheet, key, before, style: style() } });
        }
        return second;
      });
    });
  }

  /** `seen` gets what each transaction of the step changed. */
  undo(seen: (changes: RawChange[]) => void): ActionReturn {
    const step = this.done.pop();
    let value = false;
    return this.watch(
      () => this.model.undo(),
      (changes) => {
        seen(changes);
        const pair = step?.pair;
        if (pair) value ||= changes.some((c) => c.kind === 'cells' && c.sheet === pair.sheet && c.set.some(([k, v]) => k === pair.key && same(v, pair.before)));
      },
      (result) => {
        if (!('done' in result)) return;
        const pair = step?.pair;
        // Else the model passed over a value another wrote over, and took the format back at once.
        if (pair && value && (this.model.raw.sheets.get(pair.sheet)?.cellStyles.get(pair.key) ?? null) === pair.style) {
          this.watch(() => this.model.undo(), seen, () => {});
        }
        if (step) this.undone.push(step);
      },
    );
  }

  redo(seen: (changes: RawChange[]) => void): ActionReturn {
    const step = this.undone.pop();
    let format = false;
    return this.watch(
      () => this.model.redo(),
      (changes) => {
        seen(changes);
        const pair = step?.pair;
        if (pair) format ||= changes.some((c) => c.kind === 'cellStyles' && c.sheet === pair.sheet && c.set.some(([k, v]) => k === pair.key && v === pair.style));
      },
      (result) => {
        if (!('done' in result)) return;
        const pair = step?.pair;
        if (pair && format && same(this.model.raw.sheets.get(pair.sheet)?.cells.get(pair.key) ?? null, pair.before)) {
          this.watch(() => this.model.redo(), seen, () => {});
        }
        if (step) this.done.push(step);
      },
    );
  }
}

const same = (a: StoredCell | null, b: StoredCell | null): boolean => JSON.stringify(a) === JSON.stringify(b);
