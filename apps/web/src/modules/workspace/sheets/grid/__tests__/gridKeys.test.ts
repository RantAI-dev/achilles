import { describe, expect, it } from 'bun:test';
import { keyAction, type KeyAction, type KeyPress, type KeyState } from '../gridKeys';
import { selectCell, selectRange, selectRows } from '../selection';
import type { Area, GridSelection, Pos } from '../types';
import { counted, farMerges, model, type ModelSpec } from './sheetModel';

interface Setup extends ModelSpec {
  at?: [number, number];
  /** Anchor first, then the other corner. */
  range?: [number, number, number, number];
  selection?: GridSelection;
  edit?: 'typed' | 'present';
  caret?: boolean;
  readOnly?: boolean;
  pointing?: boolean;
  point?: KeyState['point'];
  released?: boolean;
  tabStart?: number;
  via?: Pos;
}

function stateOf(setup: Setup): KeyState {
  const sheet = model(setup);
  const [row, col] = setup.at ?? [5, 5];
  const selection =
    setup.selection ??
    (setup.range
      ? selectRange(sheet.merges, { row: setup.range[0], col: setup.range[1] }, { row: setup.range[2], col: setup.range[3] })
      : selectCell(sheet.merges, { row, col }));
  return {
    sheet,
    selection,
    memory: { tabStart: setup.tabStart ?? null, via: setup.via ?? null },
    edit: setup.edit ? { mode: setup.edit, at: selection.active, caret: setup.caret } : null,
    readOnly: setup.readOnly ?? false,
    pointing: setup.pointing ?? false,
    point: setup.point ?? null,
    released: setup.released ?? false,
    page: { width: 300, height: 100 },
    mac: false,
  };
}

/** "Ctrl+Shift+ArrowDown" */
function press(chord: string): KeyPress {
  const parts = chord === ' ' ? [' '] : chord.split('+');
  const key = parts.pop() as string;
  return {
    key: key === 'Space' ? ' ' : key,
    ctrlKey: parts.includes('Ctrl'),
    metaKey: parts.includes('Meta'),
    shiftKey: parts.includes('Shift'),
    altKey: parts.includes('Alt'),
  };
}

const act = (chord: string, setup: Setup = {}): KeyAction => keyAction(stateOf(setup), press(chord));

/** The active cell and the area after a key that moves the selection. */
function moved(chord: string, setup: Setup = {}) {
  const action = act(chord, setup);
  if (action.type !== 'select' && action.type !== 'commit') throw new Error(`no selection: ${action.type}`);
  const { active, area } = action.selection;
  return { active: [active.row, active.col], area: [area.top, area.left, area.bottom, area.right] };
}
const cell = (row: number, col: number) => ({ active: [row, col], area: [row, col, row, col] });

const block = ['5,5', '5,6', '5,7', '5,10', '6,5', '7,5'];
const merge: Area = { top: 2, left: 2, bottom: 4, right: 3 };

describe('moving', () => {
  const table: [string, Setup, ReturnType<typeof cell>][] = [
    ['ArrowDown', {}, cell(6, 5)],
    ['ArrowUp', {}, cell(4, 5)],
    ['ArrowLeft', {}, cell(5, 4)],
    ['ArrowRight', {}, cell(5, 6)],
    ['ArrowUp', { at: [1, 5] }, cell(1, 5)],
    ['ArrowRight', { at: [5, 26] }, cell(5, 26)],
    ['ArrowDown', { hiddenRows: [6, 7] }, cell(8, 5)],
    ['ArrowRight', { hiddenCols: [6] }, cell(5, 7)],
    ['Ctrl+ArrowRight', { filled: block }, cell(5, 7)],
    ['Ctrl+ArrowRight', { filled: block, at: [5, 7] }, cell(5, 10)],
    ['Ctrl+ArrowRight', { filled: block, at: [5, 8] }, cell(5, 10)],
    ['Ctrl+ArrowRight', { filled: block, at: [5, 10] }, cell(5, 26)],
    ['Ctrl+ArrowDown', { filled: block }, cell(7, 5)],
    ['Ctrl+ArrowUp', { filled: block, at: [7, 5] }, cell(5, 5)],
    ['Ctrl+ArrowLeft', { filled: block, at: [5, 4] }, cell(5, 1)],
    ['Meta+ArrowDown', {}, cell(5, 5)],
    ['Home', {}, cell(5, 1)],
    ['Home', { hiddenCols: [1] }, cell(5, 2)],
    ['End', { filled: block }, cell(5, 10)],
    ['End', {}, cell(5, 26)],
    ['Ctrl+Home', {}, cell(1, 1)],
    ['Ctrl+End', { lastUsed: { row: 40, col: 9 } }, cell(40, 9)],
    ['Ctrl+End', { filled: ['40,2', '3,9'] }, cell(40, 9)],
    ['Ctrl+End', { rows: 200_000, cols: 16_384 }, cell(200_000, 16_384)],
    ['PageDown', {}, cell(10, 5)],
    ['PageUp', {}, cell(1, 5)],
    ['Alt+PageDown', {}, cell(5, 8)],
    ['Alt+PageUp', {}, cell(5, 2)],
    ['PageDown', { at: [100, 5] }, cell(100, 5)],
  ];
  for (const [chord, setup, expected] of table) {
    it(`${chord} ${JSON.stringify(setup)}`, () => {
      // Meta is not the command key off a Mac, so the browser keeps it.
      if (chord.startsWith('Meta')) expect(act(chord, setup).type).toBe('ignore');
      else expect(moved(chord, setup)).toEqual(expected);
    });
  }

  it('uses Cmd on a Mac', () => {
    const state = { ...stateOf({ filled: block }), mac: true };
    const action = keyAction(state, press('Meta+ArrowDown'));
    expect(action.type === 'select' && action.selection.active).toEqual({ row: 7, col: 5 });
    expect(keyAction(state, press('Ctrl+ArrowDown')).type).toBe('ignore');
  });

  it('moves over a merge as one cell and comes out in the column it went in', () => {
    const into = act('ArrowDown', { merges: [merge], at: [1, 3] });
    if (into.type !== 'select') throw new Error(into.type);
    expect(into.selection.active).toEqual({ row: 2, col: 2 });
    expect(into.selection.area).toEqual(merge);
    expect(into.memory.via).toEqual({ row: 2, col: 3 });
    expect(moved('ArrowDown', { merges: [merge], selection: into.selection, via: into.memory.via! })).toEqual(cell(5, 3));
    expect(moved('ArrowRight', { merges: [merge], at: [2, 2] })).toEqual(cell(2, 4));
  });

  it('scrolls back to the start when Home goes to a frozen cell', () => {
    const setup: Setup = { frozenRows: 2, frozenCols: 1, at: [50, 9] };
    const home = act('Home', setup);
    expect(home.type === 'select' && [home.selection.active, home.reveal]).toEqual([{ row: 50, col: 1 }, { row: 50, col: 2 }]);
    const first = act('Ctrl+Home', setup);
    expect(first.type === 'select' && [first.selection.active, first.reveal]).toEqual([{ row: 1, col: 1 }, { row: 3, col: 2 }]);
  });

  it('reveals where it went', () => {
    const action = act('Shift+ArrowDown', { range: [5, 5, 8, 6] });
    expect(action.type === 'select' && action.reveal).toEqual({ row: 9, col: 6 });
  });
});

describe('growing the selection', () => {
  const table: [string, Setup, number[]][] = [
    ['Shift+ArrowDown', {}, [5, 5, 6, 5]],
    ['Shift+ArrowUp', { range: [5, 5, 8, 6] }, [5, 5, 7, 6]],
    ['Shift+ArrowLeft', {}, [5, 4, 5, 5]],
    ['Ctrl+Shift+ArrowRight', { filled: block }, [5, 5, 5, 7]],
    ['Shift+Home', {}, [5, 1, 5, 5]],
    ['Ctrl+Shift+Home', {}, [1, 1, 5, 5]],
    ['Shift+PageDown', {}, [5, 5, 10, 5]],
    ['Shift+ArrowDown', { merges: [merge], at: [1, 2] }, [1, 2, 4, 3]],
  ];
  for (const [chord, setup, area] of table) {
    it(`${chord} ${JSON.stringify(setup)}`, () => {
      const action = act(chord, setup);
      if (action.type !== 'select') throw new Error(action.type);
      const a = action.selection.area;
      expect([a.top, a.left, a.bottom, a.right]).toEqual(area);
      expect(action.selection.anchor).toEqual(stateOf(setup).selection.anchor);
    });
  }

  it('shrinks past a merge that made the area larger than the corners', () => {
    const setup: Setup = { merges: [merge], selection: selectRange([merge], { row: 1, col: 1 }, { row: 2, col: 2 }) };
    expect(setup.selection!.area).toEqual({ top: 1, left: 1, bottom: 4, right: 3 });
    const up = act('Shift+ArrowUp', setup);
    expect(up.type === 'select' && up.selection.area).toEqual({ top: 1, left: 1, bottom: 1, right: 3 });
  });

  it('keeps whole rows whole', () => {
    const selection = selectRows(model(), 5, 5);
    const down = act('Shift+ArrowDown', { selection });
    expect(down.type === 'select' && down.selection.whole).toBe('rows');
    expect(down.type === 'select' && down.selection.area).toEqual({ top: 5, left: 1, bottom: 6, right: 26 });
  });

  it('selects all, whole columns and whole rows', () => {
    expect(moved('Ctrl+a')).toEqual({ active: [5, 5], area: [1, 1, 100, 26] });
    expect(moved('Ctrl+Space', { range: [5, 5, 6, 6] })).toEqual({ active: [5, 5], area: [1, 5, 100, 6] });
    expect(moved('Shift+Space', { range: [5, 5, 6, 6] })).toEqual({ active: [5, 5], area: [5, 1, 6, 26] });
  });
});

describe('Tab and Enter', () => {
  it('move one cell', () => {
    expect(moved('Tab')).toEqual(cell(5, 6));
    expect(moved('Shift+Tab')).toEqual(cell(5, 4));
    expect(moved('Enter')).toEqual(cell(6, 5));
    expect(moved('Shift+Enter')).toEqual(cell(4, 5));
  });

  it('returns to the column the first Tab of a row started in', () => {
    const first = act('Tab', { at: [5, 2] });
    if (first.type !== 'select') throw new Error(first.type);
    expect(first.memory.tabStart).toBe(2);
    const second = act('Tab', { at: [5, 3], tabStart: 2 });
    expect(second.type === 'select' && second.memory.tabStart).toBe(2);
    expect(moved('Enter', { at: [5, 4], tabStart: 2 })).toEqual(cell(6, 2));
    const arrow = act('ArrowDown', { at: [5, 4], tabStart: 2 });
    expect(arrow.type === 'select' && arrow.memory.tabStart).toBeNull();
  });

  it('walks through a range and keeps the area', () => {
    const range = selectRange([], { row: 2, col: 2 }, { row: 3, col: 3 });
    const walk = (chord: string, row: number, col: number) =>
      moved(chord, { selection: { ...range, active: { row, col } } });
    const area = [2, 2, 3, 3];
    expect(walk('Tab', 2, 2)).toEqual({ active: [2, 3], area });
    expect(walk('Tab', 2, 3)).toEqual({ active: [3, 2], area });
    expect(walk('Tab', 3, 3)).toEqual({ active: [2, 2], area });
    expect(walk('Shift+Tab', 2, 2)).toEqual({ active: [3, 3], area });
    expect(walk('Enter', 2, 2)).toEqual({ active: [3, 2], area });
    expect(walk('Enter', 3, 2)).toEqual({ active: [2, 3], area });
    expect(walk('Shift+Enter', 2, 2)).toEqual({ active: [3, 3], area });
  });

  it('walks past hidden cells and counts a merge once', () => {
    const merges = [{ top: 2, left: 2, bottom: 2, right: 3 }];
    const selection = selectRange(merges, { row: 2, col: 2 }, { row: 4, col: 4 });
    const setup: Setup = { merges, selection, hiddenRows: [3] };
    expect(moved('Tab', setup).active).toEqual([2, 4]);
    expect(moved('Enter', setup).active).toEqual([4, 2]);
  });
});

describe('other keys without an edit', () => {
  const table: [string, Setup, KeyAction['type']][] = [
    ['a', {}, 'input'],
    ['=', {}, 'input'],
    [' ', {}, 'input'],
    ['Shift+A', {}, 'input'],
    ['Ctrl+Alt+@', {}, 'input'],
    ['Process', {}, 'input'],
    ['F2', {}, 'edit'],
    ['F2', { readOnly: true }, 'swallow'],
    ['Delete', {}, 'clear'],
    ['Backspace', {}, 'clear'],
    ['Delete', { readOnly: true }, 'swallow'],
    ['Ctrl+b', {}, 'format'],
    ['Ctrl+i', {}, 'format'],
    ['Ctrl+u', {}, 'format'],
    ['Ctrl+b', { readOnly: true }, 'swallow'],
    ['Ctrl+z', {}, 'undo'],
    ['Ctrl+y', {}, 'redo'],
    ['Ctrl+Shift+Z', {}, 'redo'],
    ['Ctrl+z', { readOnly: true }, 'swallow'],
    ['Ctrl+c', {}, 'ignore'],
    ['Ctrl+x', {}, 'ignore'],
    ['Ctrl+v', {}, 'ignore'],
    ['Ctrl+f', {}, 'ignore'],
    ['F5', {}, 'ignore'],
    ['ContextMenu', {}, 'menu'],
    ['Shift+F10', {}, 'menu'],
    ['Escape', {}, 'release'],
    ['Tab', { released: true }, 'ignore'],
    ['Shift+Tab', { released: true }, 'ignore'],
  ];
  for (const [chord, setup, type] of table) {
    it(`${chord} ${JSON.stringify(setup)} is ${type}`, () => {
      expect(act(chord, setup).type).toBe(type);
    });
  }

  it('clears the whole selection and names the shortcut', () => {
    expect(act('Delete', { range: [5, 5, 6, 6] })).toEqual({ type: 'clear', area: { top: 5, left: 5, bottom: 6, right: 6 } });
    expect(act('Ctrl+u')).toEqual({ type: 'format', name: 'underline' });
    expect(act('F2')).toEqual({ type: 'edit', text: null });
  });
});

describe('while editing', () => {
  const composing: KeyPress[] = [
    { ...press('Enter'), isComposing: true },
    { ...press('ArrowDown'), keyCode: 229 },
  ];

  it('leaves a key of a composition alone', () => {
    for (const key of composing) expect(keyAction(stateOf({ edit: 'typed' }), key).type).toBe('ignore');
    expect(keyAction(stateOf({}), composing[0]).type).toBe('ignore');
  });

  it('commits with Enter and Tab and moves', () => {
    const enter = act('Enter', { edit: 'present' });
    expect(enter.type === 'commit' && enter.after).toBe('down');
    expect(moved('Enter', { edit: 'present' })).toEqual(cell(6, 5));
    expect(moved('Shift+Enter', { edit: 'typed' })).toEqual(cell(4, 5));
    expect(moved('Tab', { edit: 'typed' })).toEqual(cell(5, 6));
    expect(moved('Shift+Tab', { edit: 'typed' })).toEqual(cell(5, 4));
    expect(moved('Enter', { edit: 'typed', at: [5, 4], tabStart: 2 })).toEqual(cell(6, 2));
  });

  it('commits and moves with an arrow only when typing began the edit', () => {
    const typed = act('ArrowRight', { edit: 'typed' });
    expect(typed.type === 'commit' && typed.after).toBe('right');
    expect(moved('ArrowUp', { edit: 'typed' })).toEqual(cell(4, 5));
    expect(act('ArrowRight', { edit: 'present' }).type).toBe('ignore');
    expect(act('Home', { edit: 'typed' }).type).toBe('ignore');
    expect(act('Ctrl+z', { edit: 'typed' }).type).toBe('ignore');
    expect(act('Delete', { edit: 'typed' }).type).toBe('ignore');
    expect(act('a', { edit: 'typed' }).type).toBe('input');
  });

  it('breaks the line with Alt+Enter, cancels with Escape, changes mode with F2', () => {
    expect(act('Alt+Enter', { edit: 'typed' }).type).toBe('newline');
    expect(act('Escape', { edit: 'typed' }).type).toBe('cancel');
    expect(act('F2', { edit: 'typed' }).type).toBe('caretMode');
  });

  it('points with the arrows while the parent is pointing', () => {
    const first = act('ArrowDown', { edit: 'present', pointing: true });
    expect(first.type === 'point' && first.area).toEqual({ top: 6, left: 5, bottom: 6, right: 5 });
    if (first.type !== 'point') return;
    const next = act('Shift+ArrowRight', { edit: 'typed', pointing: true, point: first.point });
    expect(next.type === 'point' && next.area).toEqual({ top: 6, left: 5, bottom: 6, right: 6 });
  });
});

describe('merges far from the cell', () => {
  it('cost a key press nothing', () => {
    const near = { top: 3, left: 2, bottom: 4, right: 3 };
    const chords = ['ArrowDown', 'ArrowRight', 'Shift+ArrowDown', 'Shift+ArrowRight', 'Tab', 'Enter', 'PageDown', 'Home'];
    const reads = (merges: Area[]) => {
      const sheet = counted(merges);
      const run = () => chords.forEach((chord) => act(chord, { merges: sheet.merges, rows: 200_000, cols: 16_384, at: [2, 2] }));
      run();
      sheet.reset();
      run();
      return sheet.reads();
    };
    expect(reads([near, ...farMerges])).toBe(reads([near]));
  });
});

describe('Ctrl+arrow past the used area', () => {
  /** The action, and how many cells it looked at. */
  const looked = (chord: string, setup: Setup) => {
    const state = stateOf(setup);
    const { text } = state.sheet;
    let cells = 0;
    state.sheet.text = (row, col) => {
      cells += 1;
      return text(row, col);
    };
    const action = keyAction(state, press(chord));
    if (action.type !== 'select') throw new Error(action.type);
    return { to: [action.reveal.row, action.reveal.col], cells };
  };
  const huge = { rows: 200_000, cols: 16_384 };
  const used = { ...huge, filled: ['40,3', '7,5'], lastUsed: { row: 40, col: 9 } };

  const table: [string, [number, number], Partial<Setup>, [number, number]][] = [
    ['Ctrl+ArrowDown', [41, 3], {}, [200_000, 3]],
    ['Ctrl+ArrowDown', [1, 12], {}, [200_000, 12]],
    ['Ctrl+ArrowRight', [50, 1], {}, [50, 16_384]],
    ['Ctrl+ArrowRight', [7, 10], {}, [7, 16_384]],
    ['Ctrl+ArrowUp', [200_000, 3], {}, [40, 3]],
    ['Ctrl+ArrowUp', [200_000, 12], {}, [1, 12]],
    ['Ctrl+ArrowLeft', [7, 16_384], {}, [7, 5]],
    ['Ctrl+Shift+ArrowDown', [41, 3], {}, [200_000, 3]],
    ['Ctrl+ArrowUp', [200_000, 3], { hiddenRows: [40], filled: ['38,3'] }, [38, 3]],
    ['Ctrl+ArrowUp', [200_000, 3], { lastUsed: { row: 0, col: 0 } }, [1, 3]],
  ];
  for (const [chord, at, over, to] of table) {
    it(`${chord} from ${at} reaches ${to} without walking there`, () => {
      const result = looked(chord, { ...used, ...over, at });
      expect(result.to).toEqual(to);
      expect(result.cells).toBeLessThan(60);
    });
  }

  it('does not search a sheet too large to search when it cannot say where its used area ends', () => {
    const sheet = { ...huge, filled: ['2,3', '900,3', '10,7', '11,7', '12,7'] };
    expect(looked('Ctrl+ArrowDown', { ...sheet, at: [3, 3] })).toMatchObject({ to: [200_000, 3] });
    expect(looked('Ctrl+ArrowDown', { ...sheet, at: [3, 3] }).cells).toBeLessThan(10);
    // What lies right next to the cell, and a filled run, are still followed.
    expect(looked('Ctrl+ArrowDown', { ...sheet, at: [1, 3] }).to).toEqual([2, 3]);
    expect(looked('Ctrl+ArrowDown', { ...sheet, at: [10, 7] }).to).toEqual([12, 7]);
  });
});

describe('Shift+arrow and a tall merge', () => {
  /** The area after each key, and how many rows were stepped over for the last one. */
  const grow = (setup: Setup, chords: string[]) => {
    const state = stateOf(setup);
    const areas: number[][] = [];
    let steps = 0;
    for (const chord of chords) {
      const { prev, next } = state.sheet.rows;
      steps = 0;
      const counting = (step: (index: number) => number) => (index: number) => {
        steps += 1;
        return step(index);
      };
      const rows = { ...state.sheet.rows, prev: counting(prev), next: counting(next) };
      const action = keyAction({ ...state, sheet: { ...state.sheet, rows } }, press(chord));
      if (action.type !== 'select') throw new Error(action.type);
      state.selection = action.selection;
      const { top, left, bottom, right } = action.selection.area;
      areas.push([top, left, bottom, right]);
    }
    return { areas, steps };
  };
  const tall = { merges: [{ top: 5, left: 2, bottom: 9, right: 2 }], at: [5, 2] as [number, number] };
  const rowsOf = (chords: string[]) => grow(tall, chords).areas.map(([top, , bottom]) => [top, bottom]);

  it('goes on in the direction of the key, and back again', () => {
    expect(rowsOf(['Shift+ArrowUp', 'Shift+ArrowUp', 'Shift+ArrowDown', 'Shift+ArrowDown', 'Shift+ArrowDown'])).toEqual([
      [4, 9], [3, 9], [4, 9], [5, 9], [5, 10],
    ]);
    expect(rowsOf(['Shift+ArrowDown', 'Shift+ArrowUp', 'Shift+ArrowUp'])).toEqual([[5, 10], [5, 9], [4, 9]]);
  });

  it('does the same sideways', () => {
    const wide = { merges: [{ top: 5, left: 3, bottom: 5, right: 6 }], at: [5, 3] as [number, number] };
    const cols = grow(wide, ['Shift+ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowRight', 'Shift+ArrowRight']).areas;
    expect(cols.map(([, left, , right]) => [left, right])).toEqual([[2, 6], [1, 6], [2, 6], [3, 6]]);
  });

  it('crosses the merge in one step', () => {
    const huge = { rows: 100_000, merges: [{ top: 100, left: 2, bottom: 50_000, right: 2 }] };
    const out = grow({ ...huge, at: [100, 2] }, ['Shift+ArrowUp']);
    expect(out.areas).toEqual([[99, 2, 50_000, 2]]);
    expect(out.steps).toBeLessThan(5);

    const up = Array.from({ length: 5 }, () => 'Shift+ArrowUp');
    const back = grow({ ...huge, at: [50_005, 2] }, [...up, 'Shift+ArrowDown']);
    expect(back.areas.slice(-2)).toEqual([[100, 2, 50_005, 2], [50_001, 2, 50_005, 2]]);
    expect(back.steps).toBeLessThan(5);
  });
});

describe('Enter with no row to go to', () => {
  const last = { rows: 20, at: [20, 7] as [number, number], tabStart: 3 };

  it('stays on the last row instead of returning to where the Tabs began', () => {
    expect(moved('Enter', last)).toEqual(cell(20, 7));
    expect(moved('Enter', { ...last, edit: 'typed' })).toEqual(cell(20, 7));
    expect(moved('Enter', { ...last, rows: 25, hiddenRows: [21, 22, 23, 24, 25] })).toEqual(cell(20, 7));
  });

  it('stays on the first row with Shift', () => {
    expect(moved('Shift+Enter', { at: [1, 7], tabStart: 3 })).toEqual(cell(1, 7));
  });
});

describe('Tab and Enter in a range that is hidden', () => {
  const range = { range: [3, 2, 6, 4] as [number, number, number, number] };

  for (const [name, hidden] of [
    ['columns', { hiddenCols: [2, 3, 4] }],
    ['rows', { hiddenRows: [3, 4, 5, 6] }],
  ] as const) {
    it(`keeps the active cell when all its ${name} are hidden`, () => {
      for (const chord of ['Tab', 'Shift+Tab', 'Enter', 'Shift+Enter']) {
        expect(moved(chord, { ...range, ...hidden })).toEqual({ active: [3, 2], area: [3, 2, 6, 4] });
      }
    });
  }
});

describe('F2 while pointing', () => {
  const pointing = { edit: 'typed' as const, pointing: true };

  it('leaves the arrows to the caret, and F2 again gives them back to pointing', () => {
    expect(act('F2', pointing).type).toBe('caretMode');
    expect(act('ArrowLeft', { ...pointing, caret: true }).type).toBe('ignore');
    expect(act('Shift+ArrowLeft', { ...pointing, caret: true }).type).toBe('ignore');
    expect(act('F2', { ...pointing, caret: true }).type).toBe('caretMode');
    expect(act('ArrowLeft', pointing).type).toBe('point');
  });

  it('keeps them there also once the parent has stopped pointing', () => {
    expect(act('ArrowLeft', { edit: 'typed', caret: true }).type).toBe('ignore');
  });
});
