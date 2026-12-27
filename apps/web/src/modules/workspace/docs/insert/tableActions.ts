// What can be done with a table, and the limits that stop it.
import type { Editor } from '@tiptap/core';
import { TextSelection, type Command, type EditorState } from '@tiptap/pm/state';
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  CellSelection,
  deleteColumn,
  deleteRow,
  deleteTable,
  findTable,
  mergeCells,
  rowIsHeader,
  selectedRect,
  splitCell,
  TableMap,
  toggleHeader,
  cellAround,
} from '@tiptap/pm/tables';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Columns2,
  PanelTop,
  Rows2,
  TableCellsMerge,
  TableCellsSplit,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { insertBlock } from './blockPlace';
import { ownUndoStep } from './imageUploads';
import { DOC_LIMITS, limitProblem } from './limits';
import { onEvenTable } from './wholeTable';

export interface TableAction {
  label: string;
  icon: LucideIcon;
  command: Command;
  /** Why the limits forbid it here; said in the menu. */
  limit?: (state: EditorState) => string | null;
  /** For an entry that is on or off. */
  checked?: (state: EditorState) => boolean;
}

const tableOf = (state: EditorState) => findTable(state.selection.$from)?.node;

export const rowLimit = (state: EditorState): string | null =>
  (tableOf(state)?.childCount ?? 0) >= DOC_LIMITS.maxTableRows ? `${DOC_LIMITS.maxTableRows} rows at most` : null;

const columnLimit = (state: EditorState): string | null => {
  const table = tableOf(state);
  return table && TableMap.get(table).width >= DOC_LIMITS.maxTableCols
    ? `${DOC_LIMITS.maxTableCols} columns at most`
    : null;
};

/** The cells the selection covers: those of a cell selection, else the one with the caret. */
function selectedCells(state: EditorState): number[] {
  const { selection } = state;
  if (selection instanceof CellSelection) {
    const found: number[] = [];
    selection.forEachCell((_, pos) => found.push(pos));
    return found;
  }
  const cell = cellAround(selection.$head);
  return cell ? [cell.pos] : [];
}

const align =
  (value: string): Command =>
  (state, dispatch) => {
    const change = selectedCells(state).filter((pos) => state.doc.nodeAt(pos)!.attrs.align !== value);
    if (change.length === 0) return false;
    if (dispatch) {
      const tr = state.tr;
      for (const pos of change) tr.setNodeAttribute(pos, 'align', value);
      dispatch(tr);
    }
    return true;
  };

/** An alignment needs the grid only to find the cells of a selection of them. */
const aligned = (value: string): Command => {
  const [alone, onGrid] = [align(value), onEvenTable(align(value))];
  return (state, dispatch, view) =>
    (state.selection instanceof CellSelection ? onGrid : alone)(state, dispatch, view);
};

export const addRowBelow = onEvenTable(addRowAfter);

export const TABLE_ACTIONS: readonly TableAction[] = [
  { label: 'Insert row above', icon: ArrowUpToLine, command: onEvenTable(addRowBefore), limit: rowLimit },
  { label: 'Insert row below', icon: ArrowDownToLine, command: addRowBelow, limit: rowLimit },
  { label: 'Insert column left', icon: ArrowLeftToLine, command: onEvenTable(addColumnBefore), limit: columnLimit },
  { label: 'Insert column right', icon: ArrowRightToLine, command: onEvenTable(addColumnAfter), limit: columnLimit },
  { label: 'Delete row', icon: Rows2, command: onEvenTable(deleteRow) },
  { label: 'Delete column', icon: Columns2, command: onEvenTable(deleteColumn) },
  { label: 'Delete table', icon: Trash2, command: deleteTable },
  {
    label: 'Header row',
    icon: PanelTop,
    // The first row, wherever the caret is; `toggleHeaderRow` would take the caret's.
    command: onEvenTable(toggleHeader('row')),
    checked: (state) => {
      const rect = selectedRect(state);
      return rowIsHeader(rect.map, rect.table, 0);
    },
  },
  { label: 'Merge cells', icon: TableCellsMerge, command: onEvenTable(mergeCells) },
  { label: 'Split cell', icon: TableCellsSplit, command: onEvenTable(splitCell) },
  { label: 'Align left', icon: AlignLeft, command: aligned('left') },
  { label: 'Align center', icon: AlignCenter, command: aligned('center') },
  { label: 'Align right', icon: AlignRight, command: aligned('right') },
];

/** Runs `command` unless the result would pass a limit; then it says why and changes nothing. */
export function runChecked(editor: Editor, command: Command): boolean {
  if (!editor.isEditable) return false;
  return command(
    editor.state,
    (tr) => {
      const problem = limitProblem(editor.state.doc, tr.doc);
      if (problem) return void toast.error(problem);
      ownUndoStep(editor);
      editor.view.dispatch(tr.scrollIntoView());
      ownUndoStep(editor);
    },
    editor.view,
  );
}

/** Three by three with a header row, the caret in the first cell. */
export const insertTable: Command = (state, dispatch) => {
  const { table, tableRow, tableCell, tableHeader } = state.schema.nodes;
  const row = (cell: typeof tableCell) =>
    tableRow.create(null, Array.from({ length: 3 }, () => cell.createAndFill()!));
  const node = table.create(null, [row(tableHeader), row(tableCell), row(tableCell)]);
  const { tr, at } = insertBlock(state, state.selection.head, node);
  dispatch?.(tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1))));
  return true;
};

/** For the toolbar's button and the item of the `/` menu. A table may stand in a table cell. */
export const canAddTable = (editor: Editor): boolean => editor.isEditable;

export function addTable(editor: Editor): void {
  if (runChecked(editor, insertTable)) editor.view.focus();
}
