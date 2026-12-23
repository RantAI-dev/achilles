// The kept versions of the seeded sheet, read back with the document model and held against the
// cells that thumbnails and the present screen draw from.
import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { listDocumentVersions, readVersionState } from '../../api/clients/docVersions';
import { SHEET_SEED } from '../../modules/workspace/sheets/model/seed';
import { mapTokens, type Token } from '../../modules/workspace/sheets/model/tokens';
import type { SheetModel, SheetView } from '../../modules/workspace/sheets/model/types';
import content from '../fixtures/workspace-content.json';
import { sheetRules } from '../sheetRules';
import { demo, modelOf, stateOf } from './sheetSocketSupport';

const BUDGET = '461c34b1-cc61-5594-941f-bcff5bc1d770';
const SHOWN: Record<string, string> = content[BUDGET].sheetCells;

const letter = (col: number) => String.fromCharCode(64 + col);

/** A stored formula as a person reads it. The fixture has no absolute or cross-sheet reference. */
function typed(view: SheetView, formula: string): string {
  const name = (row: string | number, col: string | number) => `${letter(view.colOf(String(col))!)}${view.rowOf(String(row))}`;
  return mapTokens(formula, ({ reference }: Token) => {
    if (reference.shape === 'cell') return name(reference.first.row.at, reference.first.col.at);
    if (reference.shape !== 'range') return '?';
    return `${name(reference.first.row.at, reference.first.col.at)}:${name(reference.last.row.at, reference.last.col.at)}`;
  });
}

/** The cells of the first sheet by address, each as `sheetCells` writes it. */
function addressed(model: SheetModel): Record<string, string> {
  const view = model.view(model.sheets()[0].id);
  const area = view.usedArea()!;
  const cells: Record<string, string> = {};
  for (let row = 1; row <= area.bottom; row += 1) {
    for (let col = 1; col <= area.right; col += 1) {
      const held = view.cellAt(row, col);
      if (held === undefined) continue;
      cells[`${letter(col)}${row}`] = typeof held === 'string' ? typed(view, held) : String(held);
    }
  }
  return cells;
}

/** The kept states of the seeded sheet, oldest first. */
async function history() {
  const app = demo();
  const { data, generation } = await listDocumentVersions(app.transport, BUDGET);
  const states = await Promise.all([...data].reverse().map((version) => readVersionState(app.transport, BUDGET, version.id)));
  return { app, data, generation, states };
}

describe('the seeded sheet', () => {
  test('has two or three kept versions, the newest one shown', async () => {
    const { app, data, generation, states } = await history();
    expect(generation).toBe(1);
    expect(data.length).toBeGreaterThanOrEqual(2);
    expect(data.length).toBeLessThanOrEqual(3);
    expect(data.map((version) => version.isCurrent)).toEqual(data.map((_, at) => at === 0));
    expect(new Set(data.map((version) => version.kind))).toEqual(new Set(['named', 'checkpoint']));
    expect(await stateOf(app, BUDGET)).toEqual(states[states.length - 1]);
  });

  test('holds the cells of the thumbnail, and each older version a part of them', async () => {
    const { states } = await history();
    const kept = states.map((state) => addressed(modelOf(state)));
    expect(kept[kept.length - 1]).toEqual(SHOWN);
    for (let at = 0; at < kept.length - 1; at += 1) {
      expect(SHOWN).toMatchObject(kept[at]);
      expect(Object.keys(kept[at]).length).toBeLessThan(Object.keys(kept[at + 1]).length);
    }
  });

  test('keeps numbers as numbers and formulas in the stored form', async () => {
    const { states } = await history();
    const model = modelOf(states[states.length - 1]);
    const view = model.view(model.sheets()[0].id);
    expect(view.cellAt(2, 2)).toBe(4500);
    expect(view.cellAt(2, 4)).toBe(`=\`${view.rowAt(2)},${view.colAt(2)}\`-\`${view.rowAt(2)},${view.colAt(3)}\``);
  });

  test('has a bold header, number formats, column widths and one frozen row', async () => {
    const { states } = await history();
    const model = modelOf(states[states.length - 1]);
    const id = model.sheets()[0].id;
    const view = model.view(id);
    for (let col = 1; col <= 5; col += 1) {
      expect(view.styleAt(1, col)?.bold).toBe(true);
      expect(view.colSize(col)).toBeGreaterThan(0);
    }
    for (let row = 2; row <= 7; row += 1) {
      for (const col of [2, 3, 4]) expect(view.styleAt(row, col)?.numFmt).toBe('#,##0');
      expect(view.styleAt(row, 5)?.numFmt).toBe('0%');
    }
    expect([model.raw.sheets.get(id)!.frozenRows, model.raw.sheets.get(id)!.frozenCols ?? 0]).toEqual([1, 0]);
  });

  test('holds only what the rules take from a client', async () => {
    const { states } = await history();
    const seeded = new Y.Doc();
    Y.applyUpdate(seeded, SHEET_SEED);
    for (const state of states) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      const check = sheetRules.open(seeded, { blobAllowed: () => false });
      expect(check.takes(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(seeded)))).toBe(true);
      check.destroy();
    }
  });

  test('every other sheet of the demo starts empty', async () => {
    const app = demo();
    const others = [...app.store.workspace.assets.values()].filter((asset) => asset.kind === 'sheet' && asset.id !== BUDGET);
    for (const asset of others) expect([...app.store.docVersions.documentOf(asset.id).state]).toEqual([0, 0]);
  });
});
