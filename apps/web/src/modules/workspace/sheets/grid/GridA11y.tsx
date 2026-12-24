/** The grid as a screen reader meets it: the visible window as DOM, and what a selection says. */
import { memo, useEffect, useRef, useState } from 'react';
import { filterWords } from './a11yText';
import { cellName, columnName } from './columnName';
import { anchorOf, contains, growToMerges, mergeAt, sameArea } from './selection';
import type { GridFill, GridFilter, GridSelection, GridSource, Pos } from './types';

const ANNOUNCE_AFTER = 500;

export const gridIdOf = (prefix: string): string => `${prefix}-grid`;
export const cellIdOf = (prefix: string, pos: Pos): string => `${prefix}-r${pos.row}c${pos.col}`;

interface GridA11yProps {
  prefix: string;
  source: GridSource;
  label: string;
  describedBy: string;
  readOnly: boolean;
  selection: GridSelection;
  /** The rows and columns in view when scrolling last came to rest. */
  inView: { rows: number[]; cols: number[] };
  filter?: GridFilter;
}

/** What is in view plus the active cell, which must be there for the textarea to point at. */
const including = (indices: number[], index: number) =>
  indices.includes(index) ? indices : [...indices, index].sort((a, b) => a - b);

export const GridA11y = memo(function GridA11y({ prefix, source, label, describedBy, readOnly, selection, inView, filter }: GridA11yProps) {
  const active = anchorOf(source.merges, selection.active);
  const rows = including(inView.rows, active.row);
  const cols = including(inView.cols, active.col);

  const cell = (row: number, col: number) => {
    const merge = mergeAt(source.merges, row, col);
    // A merge is one cell, at its first row and column that are listed.
    if (merge && (row !== rows.find((r) => r >= merge.top) || col !== cols.find((c) => c >= merge.left))) return null;
    const at = merge ? { row: merge.top, col: merge.left } : { row, col };
    const words = at.row === active.row && at.col === active.col ? filterWords(filter, selection.active) : '';
    return (
      <div
        key={col}
        id={cellIdOf(prefix, at)}
        role="gridcell"
        aria-colindex={col + 1}
        aria-label={words ? `${source.cell(at.row, at.col)?.text || 'blank'}${words}` : undefined}
        aria-selected={contains(selection.area, row, col)}
        aria-rowspan={merge ? merge.bottom - row + 1 : undefined}
        aria-colspan={merge ? merge.right - col + 1 : undefined}
      >
        {source.cell(at.row, at.col)?.text}
      </div>
    );
  };

  return (
    <div
      id={gridIdOf(prefix)}
      role="grid"
      className="sr-only"
      aria-label={label}
      aria-describedby={describedBy}
      aria-rowcount={source.rowCount + 1}
      aria-colcount={source.colCount + 1}
      aria-readonly={readOnly}
      aria-multiselectable="true"
    >
      <div role="row" aria-rowindex={1}>
        <div role="columnheader" aria-colindex={1} />
        {cols.map((col) => (
          <div key={col} role="columnheader" aria-colindex={col + 1}>
            {columnName(col)}
          </div>
        ))}
      </div>
      {rows.map((row) => (
        <div key={row} role="row" aria-rowindex={row + 1}>
          <div role="rowheader" aria-colindex={1}>
            {row}
          </div>
          {cols.map((col) => cell(row, col))}
        </div>
      ))}
    </div>
  );
});

export function SelectionAnnouncer({ source, selection, report }: { source: GridSource; selection: GridSelection; report?: GridFill['report'] }) {
  const [said, setSaid] = useState('');
  const { area } = selection;
  const active = anchorOf(source.merges, selection.active);
  const one = growToMerges({ top: active.row, bottom: active.row, left: active.col, right: active.col }, source.merges);
  const range = sameArea(area, one)
    ? ''
    : `${cellName({ row: area.top, col: area.left })} to ${cellName({ row: area.bottom, col: area.right })} selected`;

  // What a fill did stands in place of the count, until the selection is another.
  const spent = useRef<GridFill['report']>(null);
  if (report && !sameArea(report.area, area)) spent.current = report;
  const next = report && report !== spent.current ? report.text : range;

  useEffect(() => {
    if (!next) return setSaid('');
    const timer = window.setTimeout(() => setSaid(next), ANNOUNCE_AFTER);
    return () => window.clearTimeout(timer);
  }, [next]);

  return (
    <div aria-live="polite" className="sr-only">
      {said}
    </div>
  );
}
