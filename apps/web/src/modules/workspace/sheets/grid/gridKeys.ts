/** What a key does, as a pure function of the grid's state. The caller carries the action out. */
import { mergeIndex } from './mergeIndex';
import * as move from './moveKeys';
import type { Direction } from './moveKeys';
import {
  anchorOf, areaOf, growToMerges, leadOf, mergeAt, sameArea, selectAll, selectCell, selectCols, selectRows,
  type SheetModel,
} from './selection';
import type { AfterCommit, Area, GridSelection, GridShortcut, Pos } from './types';

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface KeyMemory {
  /** The column the first Tab of a row started in; Enter returns to it. */
  tabStart: number | null;
  /** The cell by which a merge was entered, so that leaving it keeps the row or column. */
  via: Pos | null;
}

export const noMemory: KeyMemory = { tabStart: null, via: null };

export interface PointState {
  anchor: Pos;
  lead: Pos;
}

export interface KeyState {
  sheet: SheetModel;
  selection: GridSelection;
  memory: KeyMemory;
  /** 'typed': begun by typing, arrows commit. 'present': arrows move the caret. */
  /** `caret`: F2 was pressed while pointing, so the arrows move the caret until F2 is pressed again. */
  edit: { mode: 'typed' | 'present'; at: Pos; caret?: boolean } | null;
  readOnly: boolean;
  /** The active cell has a filter button. */
  filterButton?: boolean;
  pointing: boolean;
  point: PointState | null;
  /** Escape was pressed with nothing edited, so the next Tab leaves the grid. */
  released: boolean;
  /** The scrolling part of the view, in CSS pixels. */
  page: { width: number; height: number };
  mac: boolean;
}

interface Moved {
  selection: GridSelection;
  reveal: Pos;
  memory: KeyMemory;
}

export type KeyAction =
  /** The browser's own behaviour. */
  | { type: 'ignore' }
  /** The textarea takes the key; its input event starts or changes the edit. */
  | { type: 'input' }
  /** Handled, and nothing happens. */
  | { type: 'swallow' }
  | ({ type: 'select' } & Moved)
  | ({ type: 'commit'; after: AfterCommit } & Moved)
  | { type: 'point'; point: PointState; area: Area; reveal: Pos }
  | { type: 'edit'; text: string | null }
  | { type: 'caretMode' }
  | { type: 'cancel' }
  | { type: 'newline' }
  | { type: 'clear'; area: Area }
  | { type: 'format'; name: GridShortcut }
  | { type: 'fill'; direction: 'down' | 'right' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'menu' }
  | { type: 'filter' }
  | { type: 'release' };

const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const SHORTCUTS: Record<string, GridShortcut> = { b: 'bold', i: 'italic', u: 'underline' };
const FILLS: Record<string, 'down' | 'right'> = { d: 'down', r: 'right' };

/** Where a movement starts: the cell a merge was entered by, when it still lies in the active one. */
function cursor({ sheet, selection, memory }: KeyState): Pos {
  const { active } = selection;
  if (!memory.via) return active;
  const anchor = anchorOf(sheet.merges, memory.via);
  return anchor.row === active.row && anchor.col === active.col ? memory.via : active;
}

/** The selection on one cell, reached from `target`. */
function goTo(sheet: SheetModel, target: Pos, tabStart: number | null = null): Moved {
  const selection = selectCell(sheet.merges, target);
  const inside = selection.active.row !== target.row || selection.active.col !== target.col;
  return { selection, reveal: target, memory: { tabStart, via: inside ? target : null } };
}

/** The selection with its moving corner at `lead`. */
function extended(state: KeyState, lead: Pos): GridSelection {
  const { sheet, selection } = state;
  const { anchor, whole } = selection;
  const area = areaOf(anchor, lead);
  if (whole === 'rows' || whole === 'all') Object.assign(area, { left: 1, right: sheet.cols.count });
  if (whole === 'cols' || whole === 'all') Object.assign(area, { top: 1, bottom: sheet.rows.count });
  return { ...selection, area: growToMerges(area, sheet.merges) };
}

const extendTo = (state: KeyState, lead: Pos): KeyAction => ({
  type: 'select',
  selection: extended(state, lead),
  reveal: lead,
  memory: noMemory,
});

/**
 * Every row (or column) of a merge that crosses the moving side gives the same area, so the corner
 * goes straight to the merge's far edge.
 */
function acrossMerge({ sheet, selection }: KeyState, lead: Pos, vertical: boolean, sign: number): Pos {
  const area = areaOf(selection.anchor, lead);
  const side = vertical ? { ...area, top: lead.row, bottom: lead.row } : { ...area, left: lead.col, right: lead.col };
  const held = mergeIndex(sheet.merges).within(side);
  if (!held.length) return lead;
  if (vertical) return { ...lead, row: sign > 0 ? Math.max(...held.map((m) => m.bottom)) : Math.min(...held.map((m) => m.top)) };
  return { ...lead, col: sign > 0 ? Math.max(...held.map((m) => m.right)) : Math.min(...held.map((m) => m.left)) };
}

/** Shift+arrow: moves the corner until the area changes, past merges that hold it open. */
function extendStep(state: KeyState, direction: Direction, jump: boolean): KeyAction {
  const { sheet, selection } = state;
  let lead = leadOf(selection, sheet.merges, direction);
  for (;;) {
    const vertical = direction === 'up' || direction === 'down';
    const sign = direction === 'down' || direction === 'right' ? 1 : -1;
    const axis = vertical ? sheet.rows : sheet.cols;
    const from = vertical ? lead.row : lead.col;
    const line = vertical ? selection.anchor.col : selection.anchor.row;
    const to = jump ? move.blockEdge(sheet, vertical, line, from, sign) : move.stepDown(axis, from, sign);
    if (to === from) return extendTo(state, lead);
    lead = vertical ? { ...lead, row: to } : { ...lead, col: to };
    if (!sameArea(extended(state, lead).area, selection.area)) return extendTo(state, lead);
    lead = acrossMerge(state, lead, vertical, sign);
  }
}

/** Tab and Enter: one cell on, or through the selected range. */
function advance(state: KeyState, key: 'Tab' | 'Enter', back: boolean): Moved {
  const { sheet, selection, memory } = state;
  if (move.isRange(sheet, selection)) {
    const active = move.walkRange(sheet, selection, back ? -1 : 1, key === 'Tab');
    return { selection: { ...selection, active }, reveal: active, memory: noMemory };
  }
  const from = cursor(state);
  if (key === 'Tab') {
    return goTo(sheet, move.step(sheet, from, back ? 'left' : 'right'), memory.tabStart ?? from.col);
  }
  const to = move.step(sheet, from, back ? 'up' : 'down');
  // With no row to go to, Enter does not go sideways either.
  if (to === from) return goTo(sheet, from, memory.tabStart);
  return goTo(sheet, { row: to.row, col: memory.tabStart ?? to.col });
}

/** The arrows, Home, End and the page keys, without Tab and Enter. */
function movement(state: KeyState, press: KeyPress, mod: boolean): KeyAction | null {
  const { sheet, page } = state;
  const { key, shiftKey, altKey } = press;
  const go = (target: Pos): KeyAction => ({ type: 'select', ...goTo(sheet, target) });
  const direction = ARROWS[key];
  if (direction) {
    if (altKey) return { type: 'ignore' };
    if (shiftKey) return extendStep(state, direction, mod);
    return go(move.step(sheet, cursor(state), direction, mod));
  }
  const toward = key === 'PageUp' ? (altKey ? 'left' : 'up') : undefined;
  const at = shiftKey ? leadOf(state.selection, sheet.merges, toward) : cursor(state);
  let target: Pos;
  switch (key) {
    case 'Home':
      target = { row: mod ? sheet.rows.first() : at.row, col: sheet.cols.first() };
      break;
    case 'End':
      target = mod ? move.lastCell(sheet) : { row: at.row, col: move.lastFilledCol(sheet, at.row) };
      break;
    case 'PageUp':
    case 'PageDown': {
      if (mod) return { type: 'ignore' };
      const sign = key === 'PageDown' ? 1 : -1;
      target = altKey
        ? { row: at.row, col: move.pageStep(sheet.cols, at.col, sign, page.width) }
        : { row: move.pageStep(sheet.rows, at.row, sign, page.height), col: at.col };
      break;
    }
    default:
      return null;
  }
  const action = shiftKey ? extendTo(state, target) : go(target);
  if (key !== 'Home' || action.type !== 'select') return action;
  // A frozen cell is always in view, so revealing it would leave the rest scrolled away.
  const reveal = {
    row: mod ? Math.max(target.row, sheet.frozenRows + 1) : target.row,
    col: Math.max(target.col, sheet.frozenCols + 1),
  };
  return { ...action, reveal };
}

function pointed(state: KeyState, at: Pos, direction: Direction, press: KeyPress, mod: boolean): KeyAction {
  const from = state.point ?? { anchor: at, lead: at };
  // Without Shift the reference moves on from its first corner; with it the other corner moves.
  const lead = move.step(state.sheet, press.shiftKey ? from.lead : from.anchor, direction, mod);
  const anchor = press.shiftKey ? from.anchor : lead;
  const area = growToMerges(areaOf(anchor, lead), state.sheet.merges);
  return { type: 'point', point: { anchor, lead }, area, reveal: lead };
}

function editingKey(state: KeyState, edit: NonNullable<KeyState['edit']>, press: KeyPress, mod: boolean): KeyAction {
  const { key, shiftKey, altKey } = press;
  const commit = (after: AfterCommit, moved: Moved): KeyAction => ({ type: 'commit', after, ...moved });
  if (key === 'Enter') {
    if (altKey) return { type: 'newline' };
    return commit(shiftKey ? 'up' : 'down', advance(state, 'Enter', shiftKey));
  }
  if (key === 'Tab') return commit(shiftKey ? 'left' : 'right', advance(state, 'Tab', shiftKey));
  if (key === 'Escape') return { type: 'cancel' };
  if (key === 'F2') return { type: 'caretMode' };
  const direction = ARROWS[key];
  if (direction && !altKey) {
    if (edit.caret) return { type: 'ignore' };
    if (state.pointing) return pointed(state, edit.at, direction, press, mod);
    if (edit.mode === 'typed' && !shiftKey && !mod) {
      return commit(direction, goTo(state.sheet, move.step(state.sheet, cursor(state), direction)));
    }
    return { type: 'ignore' };
  }
  const name = mod ? SHORTCUTS[key.toLowerCase()] : undefined;
  if (name) return { type: 'format', name };
  // Not the browser's bookmark or reload while an edit is open either.
  if (mod && !shiftKey && FILLS[key.toLowerCase()]) return { type: 'swallow' };
  return !mod && key.length === 1 ? { type: 'input' } : { type: 'ignore' };
}

export function keyAction(state: KeyState, press: KeyPress): KeyAction {
  const { key, ctrlKey, metaKey, shiftKey, altKey } = press;
  // Enter and the arrows of a composition belong to the input method.
  if (press.isComposing || press.keyCode === 229) return { type: 'ignore' };
  const mod = state.mac ? metaKey : ctrlKey;
  // Ctrl on a Mac and the Windows key elsewhere are not the command key: the system or the text field has them.
  if ((state.mac ? ctrlKey : metaKey) && key !== ' ') return { type: 'ignore' };
  // Ctrl with Alt is AltGr, which types characters.
  const command = mod && !altKey;
  if (state.edit) return editingKey(state, state.edit, press, command);

  const { sheet, selection, readOnly } = state;
  const write = (action: KeyAction): KeyAction => (readOnly ? { type: 'swallow' } : action);
  const select = (next: GridSelection): KeyAction => ({
    type: 'select',
    selection: next,
    reveal: next.active,
    memory: noMemory,
  });

  if (key === 'Tab') {
    return state.released || command ? { type: 'ignore' } : { type: 'select', ...advance(state, 'Tab', shiftKey) };
  }
  if (key === 'Enter') return command ? { type: 'ignore' } : { type: 'select', ...advance(state, 'Enter', shiftKey) };
  if (key === 'Escape') return { type: 'release' };
  if (key === 'ContextMenu' || (key === 'F10' && shiftKey)) return { type: 'menu' };
  if (key === 'F2') return write({ type: 'edit', text: null });
  if (key === 'ArrowDown' && altKey && !mod && !shiftKey && state.filterButton) return write({ type: 'filter' });
  if (key === 'Delete' || key === 'Backspace') return write({ type: 'clear', area: selection.area });
  // Cmd+Space is the system's on a Mac, so Ctrl counts there too.
  if (key === ' ' && (ctrlKey || metaKey || shiftKey)) {
    const { area, active, anchor } = selection;
    const next = shiftKey && !ctrlKey && !metaKey
      ? selectRows(sheet, area.top, area.bottom)
      : selectCols(sheet, area.left, area.right);
    return select({ ...next, active, anchor });
  }
  const moved = movement(state, press, command);
  if (moved) return moved;
  if (command) {
    const lower = key.toLowerCase();
    if (lower === 'a') return select(selectAll(sheet, selection.active));
    if (lower === 'z') return write({ type: shiftKey ? 'redo' : 'undo' });
    if (lower === 'y') return write({ type: 'redo' });
    const toward = shiftKey ? undefined : FILLS[lower];
    // A reader keeps the browser's own keys.
    if (toward) return readOnly ? { type: 'ignore' } : { type: 'fill', direction: toward };
    const name = SHORTCUTS[lower];
    return name ? write({ type: 'format', name }) : { type: 'ignore' };
  }
  if (ctrlKey && !altKey) return { type: 'ignore' };
  const typed = key.length === 1 || key === 'Process' || key === 'Dead' || key === 'Unidentified';
  return typed ? { type: 'input' } : { type: 'ignore' };
}

/** Whether `pos` lies in the cell that is active: the cell itself or its merge. */
export function onActive(merges: readonly Area[], active: Pos, pos: Pos): boolean {
  const merge = mergeAt(merges, active.row, active.col);
  return merge
    ? pos.row >= merge.top && pos.row <= merge.bottom && pos.col >= merge.left && pos.col <= merge.right
    : pos.row === active.row && pos.col === active.col;
}
