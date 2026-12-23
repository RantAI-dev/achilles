// An independent reader of a sheet document: walks the Yjs document and applies the reading rules R1 to
// R9 of docs/sheets.md. gen.ts writes its result as the expected workbook of each fixture, in the JSON
// shape of `achilles_sheet_codec::Workbook`. It shares no code with writer.ts.

import * as Y from "../../../../apps/web/node_modules/yjs";

type Json = Record<string, unknown>;
type At = { row: number; col: number };
type Box = { top: number; left: number; bottom: number; right: number };

const MAX_MERGED = 1_000_000;
const MAX_ARRAY = 10_000;
const MAX_ARRAYS = 250_000;
const MAX_NAME = 31;

/** R1: an id that occurs twice reads as the first one. */
const unique = (ids: string[]): string[] => [...new Set(ids)];

/** An id list: its batches joined in order, nested batches in place. */
function flatten(list: unknown): string[] {
  if (!(list instanceof Y.Array)) return [];
  return list.toArray().flatMap((item) => (item instanceof Y.Array ? flatten(item) : [item as string]));
}

/** An entry list: the last entry of a key wins (R1). */
function entries(list: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!(list instanceof Y.Array)) return out;
  for (const batch of list.toArray() as Y.Array<[string, unknown]>[]) {
    for (const [key, value] of batch.toArray()) out.set(key, value);
  }
  return out;
}

/** One axis (R3): the ids, the deleted ones, and the 1-based number of each live id. */
function axisOf(sheet: Y.Map<unknown>, list: string, flags: string) {
  const all = unique(flatten(sheet.get(list)));
  const deleted = new Set(flatten(sheet.get(flags)));
  const live = all.filter((id) => !deleted.has(id));
  const number = new Map(live.map((id, index) => [id, index + 1]));
  /** R5, the larger end: the number of the last live id at or before `id`; null when not listed. */
  const atOrBefore = (id: string): number | null => {
    const at = all.indexOf(id);
    if (at < 0) return null;
    return all.slice(0, at + 1).filter((other) => !deleted.has(other)).length;
  };
  const json = all.map((id) => (deleted.has(id) ? `~${id}` : id));
  return { live, number, atOrBefore, json };
}

function content(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value.startsWith("=")) return { f: value };
  return value.startsWith("'") ? value.slice(1) : value;
}

const overlaps = (a: Box, b: Box): boolean =>
  a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;
const holds = (box: Box, at: At): boolean =>
  at.row >= box.top && at.row <= box.bottom && at.col >= box.left && at.col <= box.right;
const size = (box: Box): number => (box.bottom - box.top + 1) * (box.right - box.left + 1);
const rowMajor = (a: At, b: At): number => a.row - b.row || a.col - b.col;
const keyOf = (at: At): string => `${at.row}:${at.col}`;
const atOf = (key: string): At => {
  const [row, col] = key.split(":").map(Number);
  return { row, col };
};

function sheetOf(id: string, sheet: Y.Map<unknown>, styles: Set<string>, arrayBudget: { used: number }): Json {
  const rows = axisOf(sheet, "rows", "deletedRows");
  const cols = axisOf(sheet, "cols", "deletedCols");
  // R4: a key with a row or column that is not live is not part of the grid.
  const position = (key: string): At | null => {
    const [rowId, colId] = key.split(":");
    const row = rows.number.get(rowId);
    const col = cols.number.get(colId);
    return row === undefined || col === undefined ? null : { row, col };
  };

  const props = (list: string, live: string[]): Json => {
    const stored = entries(sheet.get(list));
    const out: Json = {};
    for (const lineId of live) {
      const value = { ...((stored.get(lineId) as Json | undefined) ?? {}) };
      if (value.style !== undefined && !styles.has(value.style as string)) delete value.style; // R7
      if (Object.keys(value).length > 0) out[lineId] = value;
    }
    return out;
  };

  const grid = new Map<string, unknown>();
  for (const [key, value] of entries(sheet.get("cells"))) {
    const at = position(key);
    if (at) grid.set(keyOf(at), value);
  }
  const cellStyles: Json = {};
  for (const [key, value] of entries(sheet.get("cellStyles"))) {
    const at = position(key);
    if (at && styles.has(value as string)) cellStyles[keyOf(at)] = value;
  }

  // R6.
  const candidates: Box[] = [];
  const merges = sheet.get("merges");
  for (const [first, last] of merges instanceof Y.Map ? (merges.entries() as Iterable<[string, string]>) : []) {
    const start = position(first);
    if (!start) continue;
    const [rowId, colId] = last.split(":");
    const bottom = rows.atOrBefore(rowId);
    const right = cols.atOrBefore(colId);
    if (bottom === null || right === null || bottom < start.row || right < start.col) continue;
    if (bottom === start.row && right === start.col) continue;
    candidates.push({ top: start.row, left: start.col, bottom, right });
  }
  candidates.sort((a, b) => a.top - b.top || a.left - b.left);
  const taken: Box[] = [];
  let covered = 0;
  for (const box of candidates) {
    if (taken.some((other) => overlaps(box, other)) || covered + size(box) > MAX_MERGED) continue;
    taken.push(box);
    covered += size(box);
  }
  for (const key of [...grid.keys()]) {
    const at = atOf(key);
    if (taken.some((box) => holds(box, at) && !(box.top === at.row && box.left === at.col))) grid.delete(key);
  }

  // R9.
  const anchors = [...grid.keys()]
    .filter((key) => typeof grid.get(key) === "object")
    .map(atOf)
    .sort(rowMajor);
  const arrays: Box[] = [];
  const cells: Json = {};
  for (const [key, value] of grid) cells[key] = content(value);
  for (const anchor of anchors) {
    const { f, to } = grid.get(keyOf(anchor)) as { f: string; to: string };
    const [rowId, colId] = to.split(":");
    const bottom = rows.atOrBefore(rowId);
    const right = cols.atOrBefore(colId);
    let end: At = anchor;
    if (bottom !== null && right !== null && bottom >= anchor.row && right >= anchor.col) {
      const box = { top: anchor.row, left: anchor.col, bottom, right };
      const crowded = [...grid.keys()].some((key) => key !== keyOf(anchor) && holds(box, atOf(key)));
      const clash = [...taken, ...arrays].some((other) => overlaps(box, other));
      if (!crowded && !clash && size(box) <= MAX_ARRAY && arrayBudget.used + size(box) <= MAX_ARRAYS) {
        end = { row: bottom, col: right };
        arrays.push(box);
        arrayBudget.used += size(box);
      }
    }
    cells[keyOf(anchor)] = { f, to: keyOf(end) };
  }

  const out: Json = {
    id,
    name: (sheet.get("name") as string | undefined) ?? "Sheet", // R2
    state: sheet.get("state") ?? "visible",
    frozenRows: sheet.get("frozenRows") ?? 0,
    frozenCols: sheet.get("frozenCols") ?? 0,
    rows: rows.json,
    cols: cols.json,
    rowProps: props("rowProps", rows.live),
    colProps: props("colProps", cols.live),
    cells,
    cellStyles,
    merges: taken,
  };
  if (sheet.get("color") !== undefined) out.color = sheet.get("color");
  return out;
}

/** R8: a name equal to an earlier one, without regard to case, gets ` (2)`, ` (3)`, within 31 units. */
function uniqueName(name: string, seen: Set<string>): string {
  let candidate = name;
  for (let n = 2; seen.has(candidate.toLowerCase()); n += 1) {
    const suffix = ` (${n})`;
    let head = "";
    for (const character of name) {
      if (head.length + character.length + suffix.length > MAX_NAME) break;
      head += character;
    }
    candidate = head + suffix;
  }
  seen.add(candidate.toLowerCase());
  return candidate;
}

function byCodePoint(a: string, b: string): number {
  const left = [...a].map((c) => c.codePointAt(0)!);
  const right = [...b].map((c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

export function read(doc: Y.Doc): Json {
  const styles: Json = doc.getMap("styles").toJSON();
  const stored = doc.getMap<Y.Map<unknown>>("sheets");
  const seen = new Set<string>();
  const budget = { used: 0 };
  const sheets: Json[] = [];
  for (const id of unique(doc.getArray<string>("order").toArray())) {
    const sheet = stored.get(id);
    if (!sheet) continue; // R2
    const out = sheetOf(id, sheet, new Set(Object.keys(styles)), budget);
    out.name = uniqueName(out.name as string, seen);
    sheets.push(out);
  }
  const present = new Set(sheets.map((sheet) => sheet.id));
  const names: Json[] = [];
  const defined = doc.getMap<string>("names");
  for (const key of [...defined.keys()].sort(byCodePoint)) {
    const slash = key.indexOf("/");
    if (slash < 0) names.push({ name: key, formula: defined.get(key) });
    else if (present.has(key.slice(0, slash))) {
      names.push({ sheet: key.slice(0, slash), name: key.slice(slash + 1), formula: defined.get(key) });
    }
  }
  const workbook: Json = { sheets, styles, names };
  const settings = doc.getMap("settings");
  for (const key of ["locale", "timeZone"]) {
    if (settings.get(key) !== undefined) workbook[key] = settings.get(key);
  }
  return workbook;
}
