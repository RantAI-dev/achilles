// The model's reading in the JSON shape of the codec's workbook, so tests can compare whole documents.
import type { SheetModel, StoredCell } from '../types';

export type Json = Record<string, unknown>;

function content(value: StoredCell, toKey: (key: string) => string): unknown {
  if (typeof value === 'object') return { f: value.f, to: toKey(value.to) };
  if (typeof value !== 'string') return value;
  if (value.startsWith('=')) return { f: value };
  return value.startsWith("'") ? value.slice(1) : value;
}

function byCodePoint(a: string, b: string): number {
  const left = [...a].map((c) => c.codePointAt(0) as number);
  const right = [...b].map((c) => c.codePointAt(0) as number);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

function sheetOf(model: SheetModel, id: string): Json {
  const raw = model.raw.sheets.get(id);
  if (!raw) throw new Error(`no raw sheet ${id}`);
  const view = model.view(id);
  const position = (key: string): { row: number; col: number } | null => {
    const [rowId, colId] = key.split(':');
    const row = view.rowOf(rowId);
    const col = view.colOf(colId);
    return row === null || col === null ? null : { row, col };
  };
  // The stored `to` as a position of the live grid, unshrunk: rule R9 is the engine's.
  const toKey = (key: string): string => {
    const [rowId, colId] = key.split(':');
    return `${view.rowReach(rowId)?.through ?? 0}:${view.colReach(colId)?.through ?? 0}`;
  };

  const cells: Json = {};
  for (const key of raw.cells.keys()) {
    const at = position(key);
    if (!at) continue;
    const value = view.cellAt(at.row, at.col);
    if (value !== undefined) cells[`${at.row}:${at.col}`] = content(value, toKey);
  }
  const cellStyles: Json = {};
  for (const [key, style] of raw.cellStyles) {
    const at = position(key);
    if (at && model.raw.styles.has(style)) cellStyles[`${at.row}:${at.col}`] = style;
  }
  const props = (list: typeof raw.rowProps, numberOf: (lineId: string) => number | null): Json => {
    const out: Json = {};
    for (const [lineId, value] of list) {
      if (numberOf(lineId) === null) continue;
      const kept = { ...value };
      if (kept.style !== undefined && !model.raw.styles.has(kept.style)) delete kept.style;
      if (Object.keys(kept).length > 0) out[lineId] = kept;
    }
    return out;
  };
  const axis = (ids: readonly string[], deleted: readonly string[]): string[] => {
    const gone = new Set(deleted);
    return ids.map((line) => (gone.has(line) ? `~${line}` : line));
  };

  const out: Json = {
    id,
    name: raw.name ?? 'Sheet',
    state: raw.state,
    frozenRows: raw.frozenRows,
    frozenCols: raw.frozenCols,
    rows: axis(raw.rows, raw.deletedRows),
    cols: axis(raw.cols, raw.deletedCols),
    rowProps: props(raw.rowProps, (line) => view.rowOf(line)),
    colProps: props(raw.colProps, (line) => view.colOf(line)),
    cells,
    cellStyles,
    merges: view.merges.map((area) => ({ ...area })),
  };
  if (raw.color !== undefined) out.color = raw.color;
  return out;
}

export function workbookOf(model: SheetModel): Json {
  const names: Json[] = [];
  for (const key of [...model.raw.names.keys()].sort(byCodePoint)) {
    const slash = key.indexOf('/');
    if (slash < 0) names.push({ name: key, formula: model.raw.names.get(key) });
    else if (model.raw.sheets.has(key.slice(0, slash))) {
      names.push({ sheet: key.slice(0, slash), name: key.slice(slash + 1), formula: model.raw.names.get(key) });
    }
  }
  const out: Json = {
    sheets: model.raw.order.map((id) => sheetOf(model, id)),
    styles: Object.fromEntries(model.raw.styles),
    names,
  };
  if (model.raw.locale !== undefined) out.locale = model.raw.locale;
  if (model.raw.timeZone !== undefined) out.timeZone = model.raw.timeZone;
  return out;
}
