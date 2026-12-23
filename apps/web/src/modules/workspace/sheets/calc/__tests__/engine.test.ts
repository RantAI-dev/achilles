// The WebAssembly engine as the worker sees it, and the limits it has in a browser's small stack.
import { describe, expect, test } from 'bun:test';
import { loadCalcEngine } from '../engine';
import type { CalcEngine, CalcSheet, CalcValue, StoredCell } from '../types';
import { book, sheet } from './support/engine';

const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
const grid = (cells: [string, StoredCell][], rest: Partial<CalcSheet> = {}) =>
  sheet(cells, { rows: ids('r', 4), cols: ids('c', 4), ...rest });

async function loaded(cells: [string, StoredCell][], rest: Partial<CalcSheet> = {}): Promise<CalcEngine> {
  const engine = await loadCalcEngine();
  engine.load(book(), [['s1', grid(cells, rest)]]);
  return engine;
}
const of = (engine: CalcEngine, careful = false, id = 's1') => Object.fromEntries(engine.calculate(careful).get(id) ?? []);
const number = (value: number): CalcValue => ({ value, text: String(value) });
const error = (code: string): CalcValue => ({ value: { error: code }, text: code });
const structure = (rest: Partial<CalcSheet>) => {
  const { cells: _cells, cellStyles: _styles, ...value } = grid([], rest);
  return value;
};

describe('the engine', () => {
  test('gives values by sheet id and cell ids, literal text without its quote', async () => {
    const engine = await loaded([['r1:c1', 6], ['r2:c1', '=`r1,c1`*7'], ['r3:c1', "'=1"], ['r4:c1', true]]);
    expect(of(engine)).toEqual({
      'r1:c1': number(6), 'r2:c1': number(42), 'r3:c1': { value: '=1', text: '=1' }, 'r4:c1': { value: true, text: 'TRUE' },
    });
  });

  test('takes changes of cells, styles, a sheet and the book', async () => {
    const engine = await loaded([['r1:c1', 2], ['r2:c1', '=`r1,c1`+`s2!r1,c1`']]);
    expect(of(engine)['r2:c1']).toEqual(error('#REF!'));
    engine.apply([
      { kind: 'sheet', sheet: 's2', value: structure({ name: 'Data' }) },
      { kind: 'cells', sheet: 's2', set: [['r1:c1', 40]] },
      { kind: 'book', value: book(['s1', 's2'], { styles: [['money', { numFmt: '0.00', bold: true }]] }) },
      { kind: 'cellStyles', sheet: 's1', set: [['r2:c1', 'money']] },
    ]);
    expect(of(engine)['r2:c1']).toEqual({ value: 42, text: '42.00' });
    // A row inserted above moves nothing that is named by id.
    engine.apply([{ kind: 'sheet', sheet: 's1', value: structure({ rows: ['r0', ...ids('r', 4)] }) }]);
    expect(of(engine)['r2:c1']).toEqual({ value: 42, text: '42.00' });
    engine.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', null]] }, { kind: 'cellStyles', sheet: 's1', set: [['r2:c1', null]] }]);
    expect(of(engine)).toEqual({ 'r2:c1': number(40) });
    engine.apply([{ kind: 'book', value: book(['s1']) }]);
    expect(engine.calculate(false).has('s2')).toBe(false);
    expect(of(engine)['r2:c1']).toEqual(error('#REF!'));
  });

  test('reads a value that breaks the rules as absent, in a change as in a load', async () => {
    const tooLong: StoredCell[] = ['x'.repeat(32_768), `=${'1+'.repeat(5_000)}1`];
    const sum: [string, StoredCell] = ['r3:c1', '=SUM(`r1,c1:r2,c1`)+1'];
    const changed = await loaded([['r1:c1', 5], ['r2:c1', 7], sum]);
    changed.apply([{ kind: 'cells', sheet: 's1', set: [['r1:c1', tooLong[0]!], ['r2:c1', tooLong[1]!]] }]);
    const fresh = await loaded([['r1:c1', tooLong[0]!], ['r2:c1', tooLong[1]!], sum]);
    expect(of(changed)).toEqual(of(fresh));
    expect(of(fresh)).toEqual({ 'r3:c1': number(1) });
  });

  test('reads a deleted row as the document does', async () => {
    const engine = await loaded([['r1:c1', 1], ['r2:c1', 2], ['r3:c1', '=SUM(`r1,c1:r2,c1`)']], { deletedRows: ['r2'] });
    expect(of(engine)).toEqual({ 'r1:c1': number(1), 'r3:c1': number(1) });
  });

  test('leaves a value of a spill past the last row or column out', async () => {
    const engine = await loaded([['r4:c3', '=SEQUENCE(2,3)']]);
    expect(of(engine)).toEqual({ 'r4:c3': number(1), 'r4:c4': number(2) });
  });

  test('with care, leaves out a function known to stop it', async () => {
    const engine = await loaded([['r1:c1', '=DATE(2026,1,1)'], ['r2:c1', '=1+1']]);
    expect(of(engine, true)).toEqual({ 'r1:c1': error('#NUM!'), 'r2:c1': number(2) });
    expect(of(engine)['r1:c1']).not.toEqual(error('#NUM!'));
  });

  test('passes over a style or a prop that breaks its rule', async () => {
    const engine = await loadCalcEngine();
    const styles = [['odd', { numFmt: 7, size: -1 }]] as unknown as [string, never][];
    engine.load(book(['s1'], { styles }), [['s1', grid([['r1:c1', 3]], { cellStyles: [['r1:c1', 'odd']] })]]);
    expect(of(engine)).toEqual({ 'r1:c1': number(3) });
  });

  test('refuses what it cannot read with a code that holds no text of a cell', async () => {
    const engine = await loaded([]);
    const secret = 'the salary is 12';
    const bad = [['r1:c1', { formula: secret }]] as unknown as [string, StoredCell][];
    for (const run of [
      () => engine.apply([{ kind: 'cells', sheet: 's1', set: bad }]),
      () => engine.load(book(), [['s1', grid(bad)]]),
    ]) {
      expect(run).toThrow(/^invalid_request$/);
    }
  });
});

// The nesting one formula may have here: `HERE_MAX_NESTING` of achilles-sheet-calc.
const BOUND = 256;
const nested = (operators: number) => [
  `=${'1+'.repeat(operators)}1`,
  `=${'-'.repeat(operators)}1`,
  `=1${'%'.repeat(operators)}`,
  `=${'1&'.repeat(operators)}1`,
  `=${'1='.repeat(operators)}1`,
  `=SUM(1,${'1+'.repeat(operators - 1)}1)`,
];
/** Sixty-four calls inside one another, with the operators spread over them. */
const calls = (operators: number) => {
  const each = Math.floor((operators - 64) / 64);
  return `=${`ABS(${'1+'.repeat(each)}`.repeat(64)}1${')'.repeat(64)}`;
};
const column = (cells: StoredCell[]): [string, CalcSheet] => [
  's1',
  sheet(cells.map((cell, index): [string, StoredCell] => [`r${index + 1}:c1`, cell]), { rows: ids('r', cells.length), cols: ['c1'] }),
];

describe('a formula in the small stack of a browser', () => {
  async function run(cells: StoredCell[]) {
    const engine = await loadCalcEngine();
    engine.load(book(), [column(cells)]);
    return engine.calculate(false).get('s1')!;
  }

  test('is calculated up to the nesting bound', async () => {
    const formulas = [...nested(BOUND), calls(BOUND)];
    const values = await run(formulas);
    formulas.forEach((formula, index) => expect([formula.slice(0, 8), values.get(`r${index + 1}:c1`)]).not.toEqual([formula.slice(0, 8), error('#NAME?')]));
  });

  test('past the bound is an error in its cell, and the engine goes on', async () => {
    const formulas = [...nested(BOUND + 1), `=${'1+'.repeat(4_000)}1`, `=${'-'.repeat(8_000)}1`];
    const values = await run([...formulas, '=2*3']);
    formulas.forEach((_, index) => expect(values.get(`r${index + 1}:c1`)).toEqual(error('#NAME?')));
    expect(values.get(`r${formulas.length + 1}:c1`)).toEqual(number(6));
  });

  test.each<[string, (below: string) => string]>([
    ['a short formula', (below) => `=${below}+1`],
    ['a formula at the bound', (below) => `=${below}${'+1'.repeat(BOUND)}`],
    ['nested calls', (below) => `=${'ABS(1+'.repeat(64)}${below}${')'.repeat(64)}`],
  ])('reads a long chain of cells, each %s', async (_what, formula) => {
    const length = 2_000;
    const cells = Array.from({ length }, (_, index): StoredCell => (index === length - 1 ? 1 : formula(`\`r${index + 2},c1\``)));
    const values = await run(cells);
    expect(typeof values.get('r1:c1')?.value).toBe('number');
  });
});
