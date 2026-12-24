/* The lines between the rows and the columns of the chosen table, which a pointer drags. The others
   see the drag as every drag, and the size is written once, when the line is let go. */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { TableBox } from '../../deck';
import { turned } from '../../edit/geometry';
import { EMU_PER_PX } from '../../stage/units';
import type { Grid } from './area';
import type { Tracks } from './commands';
import type { Tables } from './useTables';

/** No row or column is dragged to nothing: the line could not be taken hold of again. */
const LEAST = 10 * EMU_PER_PX;
/** How wide a line is to take hold of, in pixels of the screen. */
const REACH = 7;

/** One stretch of a line, from row or column `first` to before `end`. */
interface Stretch { what: Tracks; line: number; first: number; end: number }

/** Where a line runs: not across a merged cell. */
function stretches({ rows, cols, cells }: TableBox): Stretch[] {
  const crossed = new Set<string>();
  for (const { row, col, rowSpan, colSpan } of cells) {
    for (let r = row; r < row + rowSpan; r += 1) for (let c = col + 1; c < col + colSpan; c += 1) crossed.add(`column ${c} ${r}`);
    for (let c = col; c < col + colSpan; c += 1) for (let r = row + 1; r < row + rowSpan; r += 1) crossed.add(`row ${r} ${c}`);
  }
  const found: Stretch[] = [];
  for (const [what, lines, along] of [['column', cols.length, rows.length], ['row', rows.length, cols.length]] as const) {
    for (let line = 1; line < lines; line += 1) {
      for (let at = 0, first = -1; at <= along; at += 1) {
        const runs = at < along && !crossed.has(`${what} ${line} ${at}`);
        if (runs && first < 0) first = at;
        if (!runs && first >= 0) {
          found.push({ what, line, first, end: at });
          first = -1;
        }
      }
    }
  }
  return found;
}

interface Held {
  pointer: number;
  what: Tracks;
  line: number;
  /** The row or column that ends at the line, and its size as drawn. */
  track: string;
  size: number;
  from: readonly [number, number];
  by: number;
}

export function TableLines({ tables, table, grid, scale }: { tables: Tables; table: TableBox; grid: Grid; scale: number }) {
  const [moved, setMoved] = useState<{ what: Tracks; line: number; by: number } | null>(null);
  const held = useRef<Held | null>(null);
  const latest = useRef(tables);
  latest.current = tables;

  const end = (write: boolean) => {
    const drag = held.current;
    if (!drag) return;
    held.current = null;
    setMoved(null);
    if (write && drag.by) latest.current.size(drag.what, drag.track, drag.size + drag.by);
    latest.current.drag(null);
  };

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !held.current) return;
      event.preventDefault();
      event.stopPropagation();
      end(false);
    };
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      // The table went, or the right to change it.
      end(false);
    };
    // `end` reads refs only, so that of the first render does.
  }, []);

  // Somebody deleted the row or the column that was being sized.
  useEffect(() => {
    const drag = held.current;
    if (drag && !(drag.what === 'column' ? table.cols : table.rows).some((track) => track.id === drag.track)) end(false);
  }, [table]);

  const css = (emu: number) => (emu / EMU_PER_PX) * scale;

  const onPointerDown = (event: PointerEvent, { what, line }: Stretch) => {
    if (held.current || event.button !== 0) return;
    const at = what === 'column' ? grid.xs : grid.ys;
    const track = (what === 'column' ? table.cols : table.rows)[line - 1].id;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    held.current = { pointer: event.pointerId, what, line, track, size: at[line] - at[line - 1], from: [event.clientX, event.clientY], by: 0 };
  };

  const onPointerMove = (event: PointerEvent) => {
    const drag = held.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    // Along the table, however it is turned.
    const [across, down] = turned([event.clientX - drag.from[0], event.clientY - drag.from[1]], [0, 0], -table.rot);
    const by = ((drag.what === 'column' ? across : down) / scale) * EMU_PER_PX;
    drag.by = Math.round(Math.max(by, LEAST - drag.size));
    setMoved({ what: drag.what, line: drag.line, by: drag.by });
    const [x, y, w, h] = table.frame;
    const [wider, higher] = drag.what === 'column' ? [drag.by, 0] : [0, drag.by];
    latest.current.drag({ [table.id]: { frame: [x, y, w + wider, h + higher], rot: table.rot, flip: null } });
  };

  const onPointerUp = (event: PointerEvent) => {
    if (held.current?.pointer !== event.pointerId) return;
    onPointerMove(event);
    end(true);
  };

  return (
    <>
      {stretches(table).map(({ what, line, first, end: last }) => {
        const down = what === 'column';
        const [at, other] = down ? [grid.xs, grid.ys] : [grid.ys, grid.xs];
        const [near, far, length] = [css(at[line]) - REACH / 2, css(other[first]), css(other[last] - other[first])];
        return (
          <div
            key={`${what} ${line} ${first}`}
            data-line={`${what} ${line}`}
            aria-hidden="true"
            className={`pointer-events-auto absolute touch-none ${down ? 'cursor-col-resize' : 'cursor-row-resize'}`}
            style={down ? { left: near, top: far, width: REACH, height: length } : { top: near, left: far, height: REACH, width: length }}
            onPointerDown={(event) => onPointerDown(event, { what, line, first, end: last })}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => end(false)}
          />
        );
      })}
      {moved && (
        <div
          data-line="moved"
          aria-hidden="true"
          className="absolute bg-primary"
          style={
            moved.what === 'column'
              ? { left: css(grid.xs[moved.line] + moved.by), top: 0, width: 2, height: css(grid.ys[grid.ys.length - 1]) }
              : { top: css(grid.ys[moved.line] + moved.by), left: 0, height: 2, width: css(grid.xs[grid.xs.length - 1]) }
          }
        />
      )}
    </>
  );
}
