/* Over the slide: the chosen cells of a table, and the one the keys go from. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Page, TableBox } from '../../deck';
import { place } from '../../edit/SelectionChrome';
import { EMU_PER_PX } from '../../stage/units';
import { gridOf, type Rect } from './area';
import { drawnHeights } from './drawn';
import { TableLines } from './TableLines';
import type { Tables } from './useTables';

/** Read after each render: a row grows with the words typed into it. */
function useGrid(layer: React.RefObject<HTMLDivElement | null>, table: TableBox | undefined) {
  const [heights, setHeights] = useState<readonly number[]>();
  useLayoutEffect(() => {
    const slide = layer.current?.parentElement;
    const next = slide && table ? drawnHeights(slide, table) : undefined;
    setHeights((held) => (held?.join() === next?.join() ? held : next));
  });
  return table && gridOf(table, heights?.length === table.rows.length ? [...heights] : undefined);
}

export function TableLayer({ tables, page, scale }: { tables: Tables; page: Page; scale: number }) {
  const { table, rect, focus, typing, focusing, layer } = tables;
  const cell = useRef<HTMLDivElement>(null);
  const grid = useGrid(layer, table);
  // Read before the commit: a cell that is about to go still has the focus now.
  const had = !!layer.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    // Or the keys would reach nothing once somebody takes the chosen cell away.
    if (had && document.activeElement === document.body) layer.current?.parentElement?.querySelector<HTMLElement>('[role="application"]')?.focus({ preventScroll: true });
  });

  useEffect(() => {
    const slide = layer.current?.parentElement;
    const at = document.activeElement;
    if (!focusing.current || !slide) return;
    // Never from the notes or the toolbar, where a person has gone since. With the table deleted its
    // tools go too, and the focus goes back to the slide from wherever it was.
    if (focusing.current === 'cell' && at && at !== document.body && !slide.contains(at)) return;
    const to = focusing.current === 'slide' ? slide.querySelector<HTMLElement>('[role="application"]') : cell.current;
    if (!to) return;
    focusing.current = null;
    to.focus({ preventScroll: true });
  });

  const css = (emu: number) => (emu / EMU_PER_PX) * scale;
  const boxed = ({ r1, c1, r2, c2 }: Rect) => ({
    left: css(grid!.xs[c1]),
    top: css(grid!.ys[r1]),
    width: css(grid!.xs[c2 + 1] - grid!.xs[c1]),
    height: css(grid!.ys[r2 + 1] - grid!.ys[r1]),
  });
  const own = page.elements.some((element) => element.id === table?.id);

  return (
    <div ref={layer} className="pointer-events-none absolute inset-0">
      {table && grid && own && (
        <div
          className="absolute"
          style={place([table.frame[0], table.frame[1], grid.xs[grid.xs.length - 1], grid.ys[grid.ys.length - 1]], table.rot, css)}
        >
          {rect && focus && (
            <>
              <div data-area={`${rect.r1} ${rect.c1} ${rect.r2} ${rect.c2}`} className={typing ? 'absolute border-2 border-primary' : 'absolute border-2 border-primary bg-primary/10'} style={boxed(rect)} />
              {!typing && (
                <div role="grid" aria-label="Chosen cells">
                  <div role="row">
                    <div
                      ref={cell}
                      role="gridcell"
                      tabIndex={0}
                      data-cell-focus=""
                      aria-label={`Table, row ${focus.row + 1}, column ${focus.col + 1}`}
                      className="absolute outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      style={boxed({ r1: focus.row, c1: focus.col, r2: focus.row + focus.rowSpan - 1, c2: focus.col + focus.colSpan - 1 })}
                    />
                  </div>
                </div>
              )}
            </>
          )}
          <TableLines key={table.id} tables={tables} table={table} grid={grid} scale={scale} />
        </div>
      )}
    </div>
  );
}
