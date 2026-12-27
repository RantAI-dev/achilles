// The WebAssembly text functions of the page: stored form, A1 form and a typed formula that follows its cells.
import { beforeAll, describe, expect, test } from 'bun:test';
import { createSheetText, loadTextOutput, type TextOutput } from '../sheetText';
import type { CalcSheet, SheetStructure, SheetText } from '../types';
import { book } from './support/engine';

const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
type Held = SheetStructure['sheets'][number][1];
const held = (name: string, rest: Partial<CalcSheet> = {}): Held => ({
  name, state: 'visible', frozenRows: 0, frozenCols: 0, rows: ids('r', 8), cols: ids('c', 4),
  deletedRows: [], deletedCols: [], rowProps: [], colProps: [], merges: [], ...rest,
});
const structure = (first: Partial<CalcSheet> = {}, second = 'Data'): SheetStructure => ({
  book: book(['s1', 's2']),
  sheets: [['s1', held('Sheet1', first)], ['s2', held(second)]],
});
const inserted = structure({ rows: ['r0', ...ids('r', 8)] });

async function ready(text: SheetText): Promise<SheetText> {
  if (text.getSnapshot() === 'loading') {
    await new Promise<void>((done) => {
      const off = text.subscribe(() => {
        off();
        done();
      });
    });
  }
  expect(text.getSnapshot()).toBe('ready');
  return text;
}

let text: SheetText;
beforeAll(async () => {
  text = await ready(createSheetText());
  text.setStructure(structure());
});

describe('the stored form and back', () => {
  test('turns references into ids and back', () => {
    expect(text.toStable('=A1+$B$2+Data!C3', 's1')).toEqual({ ok: '=`r1,c1`+`$r2,$c2`+`s2!r3,c3`' });
    expect(text.toA1('=`r1,c1`+`$r2,$c2`+`s2!r3,c3`', 's1')).toBe('=A1+$B$2+Data!C3');
    expect(text.toA1('=`r9,c1`', 's1')).toBe('=#REF!');
  });

  test.each(['=A1+"open', "=A1+'open", '=A1)', '=A1+`x`', '=A1 ~ 2'])('says that %s cannot be read', (typed) => {
    expect(text.toStable(typed, 's1')).toEqual({ error: 'syntax' });
  });

  test('says that a formula is too long', () => {
    expect(text.toStable(`=${'1+'.repeat(4_096)}1`, 's1')).toEqual({ error: 'tooLong' });
  });
});

describe('a typed formula follows its cells', () => {
  test('from the structure that is held to the one given', () => {
    expect(text.retarget('=A1+Data!A1', 's1', 3, inserted)).toEqual({ text: '=A2+Data!A1', caret: 3 });
    // The old one stays held until it is replaced.
    expect(text.toA1('=`r1,c1`', 's1')).toBe('=A1');
    const renamed = structure({ deletedRows: ['r2'] }, 'Q1 plan');
    expect(text.retarget('+A2+Data!B3', 's1', 11, renamed)).toEqual({ text: "+#REF!+'Q1 plan'!B3", caret: 19 });
  });

  test('keeps the caret by its text, counted as the page counts it', () => {
    const rows = [...ids('x', 8), ...ids('r', 8)];
    const far = structure({ rows });
    const typed = '="😀é"&A1';
    // After the emoji: two units of UTF-16, four bytes.
    expect(text.retarget(typed, 's1', 4, far)).toEqual({ text: '="😀é"&A9', caret: 4 });
    expect(text.retarget(typed, 's1', typed.length, far)).toEqual({ text: '="😀é"&A9', caret: typed.length });
    expect(text.retarget('=A2&A1', 's1', 4, far)).toEqual({ text: '=A10&A9', caret: 5 });
  });

  // Every reference here is one cell of `s1` in a column of one letter, so what moved is known.
  const full = '=A1+SUM(B2,$C$3)*D4&"A1 é 😀"+A5';
  const moved = (cut: string) =>
    cut.replace(/"[^"]*"?|(\$?[A-D]\$?)([1-8])/g, (all, column?: string, row?: string) => (column ? `${column}${Number(row) + 1}` : all));

  test('also when it is cut off at any character', () => {
    // By characters: half of a surrogate pair is no text a page can hold.
    const characters = [...full];
    for (let end = 0; end <= characters.length; end += 1) {
      const cut = characters.slice(0, end).join('');
      expect(text.retarget(cut, 's1', cut.length, inserted)).toEqual({ text: moved(cut), caret: moved(cut).length });
    }
    expect(moved(full)).toBe('=A2+SUM(B3,$C$4)*D5&"A1 é 😀"+A6');
  });

  test.each(["=SUM(A1:B2,'Data'!A1:B2,Data!C3)+#REF!+tax", "='Sheet1'!A1+A:A+2:3", '=1.5e+3+A1%'])(
    'and %s cut off anywhere keeps the caret inside it',
    (typed) => {
      for (let end = 0; end <= typed.length; end += 1) {
        const cut = typed.slice(0, end);
        for (let caret = 0; caret <= end; caret += 1) {
          const out = text.retarget(cut, 's1', caret, inserted);
          expect(out.caret).toBeGreaterThanOrEqual(0);
          expect(out.caret).toBeLessThanOrEqual(out.text.length);
        }
      }
    },
  );
});

describe('the names of the sheets', () => {
  test('are unique, as the reading rules make them, for the structure set last', async () => {
    const fresh = await ready(createSheetText());
    expect([...fresh.shownNames()]).toEqual([]);
    fresh.setStructure(structure({ name: 'Data' }));
    expect([...fresh.shownNames()]).toEqual([['s1', 'Data'], ['s2', 'Data (2)']]);
    // What another structure would call them is not asked by moving a formula.
    fresh.retarget('=A1', 's1', 0, structure());
    expect([...fresh.shownNames()]).toEqual([['s1', 'Data'], ['s2', 'Data (2)']]);
    fresh.setStructure(structure());
    expect([...fresh.shownNames()]).toEqual([['s1', 'Sheet1'], ['s2', 'Data']]);
  });
});

describe('loading', () => {
  test('answers without a change until it is ready', () => {
    const fresh = createSheetText();
    expect(fresh.getSnapshot()).toBe('loading');
    fresh.setStructure(structure());
    expect([...fresh.shownNames()]).toEqual([]);
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=`r1,c1`');
    expect(fresh.toStable('=A1', 's1')).toEqual({ error: 'syntax' });
    expect(fresh.retarget('=A1', 's1', 3, inserted)).toEqual({ text: '=A1', caret: 3 });
  });

  test('takes a structure given while it was loading', async () => {
    const fresh = createSheetText();
    fresh.setStructure(structure());
    await ready(fresh);
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=A1');
  });

  test('that failed is tried again', async () => {
    let fails = true;
    const fresh = createSheetText(() => (fails ? Promise.reject(new Error('offline')) : loadTextOutput()));
    await new Promise<void>((done) => fresh.subscribe(done));
    expect(fresh.getSnapshot()).toBe('failed');
    fails = false;
    fresh.setStructure(structure());
    fresh.retry();
    expect(fresh.getSnapshot()).toBe('loading');
    await ready(fresh);
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=A1');
  });

  test('after a trap makes a new instance with the structure', async () => {
    const real = await loadTextOutput();
    let trap = false;
    let discarded = 0;
    const output: TextOutput = {
      open: () => {
        const handle = real.open();
        return new Proxy(handle, {
          get: (target, name) => {
            const call = Reflect.get(target, name) as (...args: unknown[]) => unknown;
            return (...args: unknown[]) => {
              if (trap) {
                trap = false;
                throw new WebAssembly.RuntimeError('unreachable');
              }
              return call.apply(target, args);
            };
          },
        });
      },
      discard: () => {
        discarded += 1;
        real.discard();
      },
    };
    const fresh = await ready(createSheetText(() => Promise.resolve(output)));
    fresh.setStructure(structure());
    trap = true;
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=`r1,c1`');
    expect(discarded).toBe(1);
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=A1');
    expect(fresh.getSnapshot()).toBe('ready');
    // The first one's instance is gone with it: it makes its own again.
    expect(text.toA1('=`r1,c1`', 's1')).toBe('=A1');
  });

  test('tells its listeners, after the call, that a trapped instance cannot be dropped', async () => {
    let opened = 0;
    const output: TextOutput = {
      open: () => {
        opened += 1;
        const trap = () => {
          throw new WebAssembly.RuntimeError('unreachable');
        };
        return { setStructure: () => {}, shownNames: trap, toStable: trap, toA1: trap, retarget: trap };
      },
      discard: () => {
        throw new Error('no new instance');
      },
    };
    const fresh = await ready(createSheetText(() => Promise.resolve(output)));
    const seen: string[] = [];
    fresh.subscribe(() => seen.push(fresh.getSnapshot()));
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=`r1,c1`');
    // A render may have made the call, so nothing is told while it runs.
    expect(seen).toEqual([]);
    expect(fresh.getSnapshot()).toBe('failed');
    await Promise.resolve();
    expect(seen).toEqual(['failed']);
    // The dead instance is not asked again, so a redraw does not tell the listeners again.
    expect(fresh.toA1('=`r1,c1`', 's1')).toBe('=`r1,c1`');
    await Promise.resolve();
    expect([opened, seen.length]).toEqual([1, 1]);
  });
});

// The screen hands `retarget` one reference at a time and puts what comes back in its place.
describe('one reference that is moved', () => {
  const moved = (reference: string, next: SheetStructure, from = structure()) => {
    text.setStructure(from);
    const formula = `=${reference}`;
    return text.retarget(formula, 's1', formula.length, next);
  };
  const alone = (reference: string) => ({ text: `=${reference}`, caret: reference.length + 1 });

  test.each([
    ['a dead one', '#REF!', inserted, '#REF!'],
    ['a cell that is deleted', 'A2', structure({ deletedRows: ['r2'] }), '#REF!'],
    ['a range with one dead end', 'A2:A4', structure({ deletedRows: ['r2'] }), 'A2:A3'],
    ['a range with its other end dead', 'A2:A4', structure({ deletedRows: ['r4'] }), 'A2:A3'],
    ['a range with nothing left', 'A2:A3', structure({ deletedRows: ['r2', 'r3'] }), '#REF!'],
    ['a sheet renamed to a name that needs quotes', 'Data!B3', structure({}, 'Q1 plan'), "'Q1 plan'!B3"],
    ['a range of such a sheet', 'Data!A1:B2', structure({}, "It's (new)"), "'It''s (new)'!A1:B2"],
    ['a whole column', 'B:B', structure({ cols: ['c0', 'c1', 'c2', 'c3', 'c4'] }), 'C:C'],
    ['a whole column that is deleted', 'B:B', structure({ deletedCols: ['c2'] }), '#REF!'],
    ['a whole column of another sheet', 'Data!B:B', structure({}, 'Q1 plan'), "'Q1 plan'!B:B"],
  ])('comes back as one: %s', (_what, reference, next, written) => {
    expect(moved(reference, next)).toEqual(alone(written));
  });

  test('also under a quoted sheet name, and with a sheet that is gone', () => {
    const quoted = structure({}, 'Q1 plan');
    const without: SheetStructure = { book: book(['s1']), sheets: [['s1', held('Sheet1')]] };
    expect(moved("'Q1 plan'!B3", structure(), quoted)).toEqual(alone('Data!B3'));
    expect(moved("'Q1 plan'!B3", without, quoted)).toEqual(alone('#REF!'));
  });
});
