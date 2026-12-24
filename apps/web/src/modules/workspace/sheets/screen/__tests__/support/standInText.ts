/**
 * The text functions for tests. They know plain references only: `A1`, `$A$1`, `A1:B2` and
 * `Sheet!A1` or `'My sheet'!A1`. The product's are WebAssembly.
 */
import type { FilterCell, FilterCondition } from '../../../model/filterTypes';
import { mapTokens, type Coord, type Token, writeToken } from '../../../model/tokens';
import type { SheetStructure, SheetText } from '../../types';

type Status = ReturnType<SheetText['getSnapshot']>;

const REFERENCE =
  /(?<![A-Za-z0-9_$.`])(?:(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!)?(\$?)([A-Z]{1,3})(\$?)([1-9][0-9]*)(?::(\$?)([A-Z]{1,3})(\$?)([1-9][0-9]*))?(?![A-Za-z0-9_(])/g;

const colNumber = (letters: string) => [...letters].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0);
const colLetters = (n: number): string => (n > 0 ? colLetters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : '');

const live = (ids: string[], deleted: string[]) => {
  const gone = new Set(deleted);
  return ids.filter((id) => !gone.has(id));
};

const lower = (text: string) => text.toLowerCase();

/** Enough of the codec's matching for the tests of the screen. */
function matches({ hide, show, if: test }: FilterCondition, [text, number]: FilterCell): boolean {
  if (hide?.includes(text) || (show && !show.includes(text))) return false;
  if (!test) return true;
  if (test.is === 'empty') return text === '';
  if (test.is === 'notEmpty') return text !== '';
  if (test.is === 'contains') return lower(text).includes(lower(test.value));
  if (test.is === 'textIs') return lower(text) === lower(test.value);
  if (test.is === 'gt') return number !== null && number > test.value;
  if (test.is === 'between') return number !== null && number >= test.value && number <= test.to;
  if (test.is === 'dateAfter') return number !== null && Math.floor(number) > test.value;
  throw new Error(`the stand-in does not match ${test.is}`);
}

export class StandInText implements SheetText {
  structure: SheetStructure = { book: { order: [], styles: [], names: [] }, sheets: [] };
  retries = 0;
  readonly retargets: { text: string; sheet: string; caret: number }[] = [];
  private listeners = new Set<() => void>();

  constructor(private status: Status = 'ready') {}

  getSnapshot = () => this.status;
  subscribe = (run: () => void) => {
    this.listeners.add(run);
    return () => this.listeners.delete(run);
  };
  retry = () => {
    this.retries += 1;
  };
  setStatus(status: Status): void {
    this.status = status;
    for (const run of this.listeners) run();
  }
  setStructure = (structure: SheetStructure) => {
    this.structure = structure;
  };
  filterCells = (condition: FilterCondition, cells: readonly FilterCell[]): boolean[] | null =>
    this.status === 'ready' ? cells.map((cell) => matches(condition, cell)) : null;

  toStable(text: string, sheet: string): { ok: string } | { error: 'syntax' | 'tooLong' } {
    if (text.length > 8192) return { error: 'tooLong' };
    const bare = text.replace(/"(?:[^"]|"")*"/g, '0');
    let depth = 0;
    for (const char of bare) {
      if (char === '(') depth += 1;
      if (char === ')') depth -= 1;
      if (depth < 0) return { error: 'syntax' };
    }
    if (depth !== 0 || bare.includes('"') || /[=+\-*/^&,;(]\s*$/.test(bare)) return { error: 'syntax' };
    return { ok: this.stable(text, sheet, this.structure).text };
  }

  toA1(stored: string, sheet: string): string {
    return mapTokens(stored, (token) => this.a1(token, sheet, this.structure));
  }

  retarget(text: string, sheet: string, caret: number, next: SheetStructure): { text: string; caret: number } {
    this.retargets.push({ text, sheet, caret });
    let moved = 0;
    const out = this.outsideStrings(text, (part, offset) =>
      part.replace(REFERENCE, (...match) => {
        const found = match[0] as string;
        const at = offset + (match[match.length - 2] as number);
        const token = this.stable(found, sheet, this.structure).text;
        const written = mapTokens(`=${token}`, (held) => this.a1(held, sheet, next)).slice(1);
        if (at + found.length <= caret) moved += written.length - found.length;
        return written;
      }),
    );
    return { text: out, caret: caret + moved };
  }

  /** `change` sees the text outside `"..."`. */
  private outsideStrings(text: string, change: (part: string, offset: number) => string): string {
    let offset = 0;
    return text
      .split(/("(?:[^"]|"")*"?)/)
      .map((part) => {
        const out = part.startsWith('"') ? part : change(part, offset);
        offset += part.length;
        return out;
      })
      .join('');
  }

  private stable(text: string, sheet: string, structure: SheetStructure): { text: string } {
    const out = this.outsideStrings(text, (part) =>
      part.replace(REFERENCE, (_found, quoted, plain, c1$, c1, r1$, r1, c2$, c2, r2$, r2) => {
        const name = quoted?.replaceAll("''", "'") ?? plain;
        const other = name === undefined ? undefined : structure.sheets.find(([, held]) => (held.name ?? 'Sheet') === name)?.[0];
        if (name !== undefined && other === undefined) return '#REF!';
        const held = new Map(structure.sheets).get(other ?? sheet);
        if (!held) return '#REF!';
        const rows = live(held.rows, held.deletedRows);
        const cols = live(held.cols, held.deletedCols);
        const coord = (absolute: string, id: string | undefined, at: number): Coord => ({ absolute: !!absolute, at: id ?? at });
        const corner = (cAbs: string, col: string, rAbs: string, row: string) => ({
          row: coord(rAbs, rows[Number(row) - 1], Number(row)),
          col: coord(cAbs, cols[colNumber(col) - 1], colNumber(col)),
        });
        const first = corner(c1$, c1, r1$, r1);
        return writeToken(
          other ?? null,
          c2 === undefined ? { shape: 'cell', first } : { shape: 'range', first, last: corner(c2$, c2, r2$, r2) },
        );
      }),
    );
    return { text: out };
  }

  private a1(token: Token, own: string, structure: SheetStructure): string {
    const held = new Map(structure.sheets).get(token.sheet ?? own);
    if (!held) return '#REF!';
    const rows = live(held.rows, held.deletedRows);
    const cols = live(held.cols, held.deletedCols);
    const number = (coord: Coord, ids: string[]): number | null => {
      if (typeof coord.at === 'number') return coord.at;
      const at = ids.indexOf(coord.at);
      return at < 0 ? null : at + 1;
    };
    const corner = (value: { row: Coord; col: Coord }): string | null => {
      const row = number(value.row, rows);
      const col = number(value.col, cols);
      return row && col ? `${value.col.absolute ? '$' : ''}${colLetters(col)}${value.row.absolute ? '$' : ''}${row}` : null;
    };
    const name = token.sheet === null ? null : (held.name ?? 'Sheet');
    const prefix = name === null ? '' : /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? `${name}!` : `'${name.replaceAll("'", "''")}'!`;
    const ref = token.reference;
    if (ref.shape !== 'cell' && ref.shape !== 'range') return '#REF!';
    const first = corner(ref.first);
    const last = ref.shape === 'range' ? corner(ref.last) : '';
    if (first === null || last === null) return '#REF!';
    return `${prefix}${first}${last ? `:${last}` : ''}`;
  }
}
