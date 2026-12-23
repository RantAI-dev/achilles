/** The worker's program run in the page, over an engine that knows sums of references. */
import { TestDocument } from '../../../calc/__tests__/support/engine';
import type { CalcPort, FromWorker, ToWorker } from '../../../calc/protocol';
import type { CalcBook, CalcChange, CalcEngine, CalcSheet, CalcValue, StoredCell } from '../../../calc/types';
import { runWorkerProgram } from '../../../calc/workerProgram';
import { scanFormula, type Coord } from '../../../model/tokens';

class SumEngine implements CalcEngine {
  private readonly document = new TestDocument();

  load(book: CalcBook, sheets: [string, CalcSheet][]): void {
    this.document.load(book, sheets);
  }
  apply(changes: CalcChange[]): void {
    this.document.apply(changes);
  }

  calculate(): Map<string, Map<string, CalcValue>> {
    const { book, sheets } = this.document.snapshot();
    const byId = new Map(sheets);
    const styles = new Map(book.styles);
    const cellsOf = new Map(sheets.map(([id, sheet]) => [id, new Map(sheet.cells)]));
    const axis = (ids: string[], deleted: string[]) => ids.filter((id) => !deleted.includes(id));
    const valueOf = (sheet: string, key: string, depth: number): number | string | boolean => {
      const cell = cellsOf.get(sheet)?.get(key) as StoredCell | undefined;
      if (cell === undefined) return 0;
      const formula = typeof cell === 'object' ? cell.f : typeof cell === 'string' && cell.startsWith('=') ? cell : null;
      if (formula !== null) return depth > 8 ? '#CYCLE!' : evaluate(sheet, formula, depth + 1);
      return typeof cell === 'string' ? cell.replace(/^'/, '') : (cell as number | boolean);
    };
    const evaluate = (own: string, formula: string, depth: number): number | string => {
      const scanned = scanFormula(formula);
      if (!('tokens' in scanned)) return '#ERROR!';
      let out = '';
      let done = 1;
      for (const token of scanned.tokens) {
        const id = token.sheet ?? own;
        const sheet = byId.get(id);
        const reference = token.reference;
        if (!sheet || (reference.shape !== 'cell' && reference.shape !== 'range')) return '#REF!';
        const rows = axis(sheet.rows, sheet.deletedRows);
        const cols = axis(sheet.cols, sheet.deletedCols);
        const at = (coord: Coord, ids: string[]) => (typeof coord.at === 'number' ? coord.at - 1 : ids.indexOf(coord.at));
        const last = reference.shape === 'range' ? reference.last : reference.first;
        let sum = 0;
        for (let row = at(reference.first.row, rows); row <= at(last.row, rows); row += 1) {
          for (let col = at(reference.first.col, cols); col <= at(last.col, cols); col += 1) {
            sum += Number(valueOf(id, `${rows[row]}:${cols[col]}`, depth));
          }
        }
        out += formula.slice(done, token.start) + String(sum);
        done = token.end;
      }
      out = (out + formula.slice(done)).replace(/SUM/g, '');
      return /^[0-9+\-*/(). ]+$/.test(out) ? (Function(`return (${out})`)() as number) : '#NAME?';
    };

    return new Map(
      book.order.flatMap((id) => {
        const sheet = byId.get(id);
        if (!sheet) return [];
        const own = new Map(sheet.cellStyles);
        const values = new Map<string, CalcValue>();
        for (const [key] of sheet.cells) {
          const value = valueOf(id, key, 0);
          const error = typeof value === 'string' && value.startsWith('#');
          const percent = styles.get(own.get(key) ?? '')?.numFmt?.includes('%');
          const text = percent && typeof value === 'number' ? `${value * 100}%` : typeof value === 'boolean' ? String(value).toUpperCase() : String(value);
          values.set(key, { value: error ? { error: value as string } : value, text });
        }
        return [[id, values] as const];
      }),
    );
  }
}

export interface TestCalc {
  start: () => CalcPort;
  /** How many workers were started. */
  started(): number;
  /** While broken, a worker fails at once. */
  broken: boolean;
  /** While held, nothing is answered. */
  held: boolean;
}

export function testCalc(): TestCalc {
  let started = 0;
  const control: TestCalc = {
    broken: false,
    held: false,
    started: () => started,
    start: () => {
      started += 1;
      let alive = true;
      let toWorker: (message: ToWorker) => void = () => {};
      let toPage: (message: FromWorker) => void = () => {};
      runWorkerProgram(
        {
          post: (message) => queueMicrotask(() => alive && !control.held && toPage(message)),
          onMessage: (run) => {
            toWorker = run;
          },
        },
        async () => {
          if (control.broken) throw new Error('no engine');
          return new SumEngine();
        },
      );
      return {
        post: (message) => {
          const copy = structuredClone(message);
          queueMicrotask(() => alive && toWorker(copy));
        },
        onMessage: (run) => {
          toPage = run;
        },
        onError: () => {},
        terminate: () => {
          alive = false;
        },
      };
    },
  };
  return control;
}
