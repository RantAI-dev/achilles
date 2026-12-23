/** The model's workbook as plain data for the calculation and the text functions. */
import type { CalcBook, CalcSheet } from '../calc/types';
import type { RawSheet, RawWorkbook } from '../model/types';

export function bookOf(raw: RawWorkbook): CalcBook {
  return {
    order: [...raw.order],
    styles: [...raw.styles],
    names: [...raw.names],
    locale: raw.locale,
    timeZone: raw.timeZone,
  };
}

export function structureOf(sheet: RawSheet): Omit<CalcSheet, 'cells' | 'cellStyles'> {
  return {
    name: sheet.name,
    state: sheet.state,
    frozenRows: sheet.frozenRows,
    frozenCols: sheet.frozenCols,
    rows: [...sheet.rows],
    cols: [...sheet.cols],
    deletedRows: [...sheet.deletedRows],
    deletedCols: [...sheet.deletedCols],
    rowProps: [...sheet.rowProps],
    colProps: [...sheet.colProps],
    merges: [...sheet.merges],
  };
}

export const sheetOf = (sheet: RawSheet): CalcSheet => ({
  ...structureOf(sheet),
  cells: [...sheet.cells],
  cellStyles: [...sheet.cellStyles],
});
