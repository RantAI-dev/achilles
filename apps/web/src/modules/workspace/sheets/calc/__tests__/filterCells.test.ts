// Which cells pass the condition of a column, asked of the real WebAssembly.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { FilterCell, FilterCondition } from '../../model/filterTypes';
import { createSheetText, loadTextOutput, type TextOutput } from '../sheetText';
import type { SheetText } from '../types';

async function ready(text: SheetText): Promise<SheetText> {
  if (text.getSnapshot() === 'loading') await new Promise<void>((done) => text.subscribe(done));
  expect(text.getSnapshot()).toBe('ready');
  return text;
}

let text: SheetText;
beforeAll(async () => {
  text = await ready(createSheetText());
});

describe('filterCells', () => {
  test('answers for each cell in its order', () => {
    const cells: FilterCell[] = [['Apple', null], ['', null], ['pear', null], ['7', 7], ['apple', null]];
    expect(text.filterCells({ hide: ['', 'Apple'] }, cells)).toEqual([false, false, true, true, true]);
    expect(text.filterCells({ show: ['pear', '7'], if: { is: 'notEmpty' } }, cells)).toEqual([false, false, true, true, false]);
    expect(text.filterCells({ hide: [] }, [])).toEqual([]);
  });

  test('takes a column of many rows at once', () => {
    const cells = Array.from({ length: 50_000 }, (_, i): FilterCell => [String(i), i]);
    const passed = text.filterCells({ if: { is: 'ge', value: 49_998 } }, cells);
    expect(passed).toHaveLength(50_000);
    expect(passed?.filter(Boolean)).toHaveLength(2);
  });

  test('takes a text with half a surrogate pair, which no document can store', () => {
    expect(text.filterCells({ if: { is: 'startsWith', value: 'a' } }, [['a\ud800', null], ['\udc00a', null]])).toEqual([true, false]);
  });

  test('answers null while there is no instance to ask', async () => {
    const loading = createSheetText(() => new Promise<TextOutput>(() => {}));
    expect(loading.filterCells({ hide: [] }, [['a', null]])).toBeNull();
    const failed = createSheetText(() => Promise.reject(new Error('offline')));
    await new Promise<void>((done) => failed.subscribe(done));
    expect(failed.filterCells({ hide: [] }, [['a', null]])).toBeNull();
  });

  test('answers null after a trap, and again with a new instance', async () => {
    const real = await loadTextOutput();
    let trap = true;
    const output: TextOutput = {
      open: () => {
        const handle = real.open();
        const filterCells = handle.filterCells.bind(handle);
        handle.filterCells = (condition, cells) => {
          if (!trap) return filterCells(condition, cells);
          trap = false;
          throw new WebAssembly.RuntimeError('unreachable');
        };
        return handle;
      },
      discard: () => real.discard(),
    };
    const fresh = await ready(createSheetText(() => Promise.resolve(output)));
    expect(fresh.filterCells({ hide: [] }, [['a', null]])).toBeNull();
    expect(fresh.filterCells({ hide: [] }, [['a', null]])).toEqual([true]);
    expect(fresh.getSnapshot()).toBe('ready');
  });
});
