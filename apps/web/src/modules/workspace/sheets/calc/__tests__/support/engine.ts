import type { CalcBook, CalcChange, CalcEngine, CalcSheet, CalcState, CalcValue, StoredCell } from '../../types';

/** A document model as the screen has one: it applies changes and gives its present state. */
export class TestDocument {
  book: CalcBook = { order: [], styles: [], names: [] };
  private sheets = new Map<string, { structure: Omit<CalcSheet, 'cells' | 'cellStyles'>; cells: Map<string, StoredCell>; cellStyles: Map<string, string> }>();

  load(book: CalcBook, sheets: [string, CalcSheet][]): void {
    this.book = structuredClone(book);
    this.sheets = new Map(
      structuredClone(sheets).map(([id, { cells, cellStyles, ...structure }]) => [id, { structure, cells: new Map(cells), cellStyles: new Map(cellStyles) }]),
    );
  }

  apply(changes: CalcChange[]): void {
    for (const change of structuredClone(changes)) {
      if (change.kind === 'book') this.book = change.value;
      else if (change.kind === 'sheet') {
        const known = this.sheets.get(change.sheet);
        this.sheets.set(change.sheet, { structure: change.value, cells: known?.cells ?? new Map(), cellStyles: known?.cellStyles ?? new Map() });
      } else {
        const sheet = this.sheets.get(change.sheet);
        if (!sheet) continue;
        const map = (change.kind === 'cells' ? sheet.cells : sheet.cellStyles) as Map<string, StoredCell>;
        for (const [key, value] of change.set) {
          if (value === null) map.delete(key);
          else map.set(key, value);
        }
      }
    }
  }

  snapshot(): CalcState {
    return structuredClone({
      book: this.book,
      sheets: [...this.sheets].map(([id, { structure, cells, cellStyles }]): [string, CalcSheet] => [
        id,
        { ...structure, cells: [...cells], cellStyles: [...cellStyles] },
      ]),
    });
  }
}

/** The rows and columns a sheet lists unless a test says otherwise. A row is there only when listed. */
const ROWS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'];
const COLS = ['c1', 'c2', 'c3'];

export function sheet(cells: [string, StoredCell][] = [], rest: Partial<CalcSheet> = {}): CalcSheet {
  return {
    state: 'visible', frozenRows: 0, frozenCols: 0, rows: [...ROWS], cols: [...COLS], deletedRows: [], deletedCols: [],
    rowProps: [], colProps: [], cells, cellStyles: [], merges: [], ...rest,
  };
}

export function book(order: string[] = ['s1'], rest: Partial<CalcBook> = {}): CalcBook {
  return { order, styles: [], names: [], ...rest };
}

/**
 * A stand-in for the engine with just enough dependencies between cells:
 * `=sum` adds the plain numbers of its sheet, `=ref:<key>` doubles the number of another cell,
 * `=boom` stops the engine unless it is careful. A style shows in the text, so it changes a value.
 */
export class StandInEngine implements CalcEngine {
  readonly calls: { kind: 'load' | 'apply' | 'calculate'; careful?: boolean; changes?: CalcChange[] }[] = [];
  private readonly document = new TestDocument();

  load(state: CalcBook, sheets: [string, CalcSheet][]): void {
    this.calls.push({ kind: 'load' });
    this.document.load(state, sheets);
  }

  apply(changes: CalcChange[]): void {
    this.calls.push({ kind: 'apply', changes });
    this.document.apply(changes);
  }

  calculate(careful: boolean): Map<string, Map<string, CalcValue>> {
    this.calls.push({ kind: 'calculate', careful });
    const { book: present, sheets } = this.document.snapshot();
    const byId = new Map(sheets);
    const result = new Map<string, Map<string, CalcValue>>();
    for (const id of present.order) {
      const found = byId.get(id);
      if (!found) continue;
      const cells = new Map(found.cells);
      const styles = new Map(found.cellStyles);
      const numbers = [...cells.values()].filter((cell): cell is number => typeof cell === 'number');
      const values = new Map<string, CalcValue>();
      for (const [key, cell] of cells) {
        const [row, col] = key.split(':');
        if (found.deletedRows.includes(row) || found.deletedCols.includes(col)) continue;
        if (!found.rows.includes(row) || !found.cols.includes(col)) continue;
        const formula = typeof cell === 'object' ? cell.f : typeof cell === 'string' && cell.startsWith('=') ? cell : null;
        let value: CalcValue['value'];
        if (formula === '=boom') {
          if (!careful) throw new Error('the engine stopped');
          value = { error: '#CAREFUL' };
        } else if (formula === '=sum') value = numbers.reduce((total, next) => total + next, 0);
        else if (formula?.startsWith('=ref:')) {
          const other = cells.get(formula.slice(5));
          value = typeof other === 'number' ? other * 2 : { error: '#REF!' };
        } else if (formula) value = formula.slice(1);
        else if (typeof cell === 'string') value = cell.startsWith("'") ? cell.slice(1) : cell;
        else value = cell as number | boolean;
        const style = styles.get(key);
        const shown = typeof value === 'object' ? value.error : String(value).toUpperCase();
        values.set(key, { value, text: style ? `${shown}|${style}` : shown });
      }
      result.set(id, values);
    }
    return result;
  }
}
